import { existsSync, readFileSync } from "node:fs";
import { RULES, computeDeny, computeScenarioDeny, enabledRules, matchByRule, DEFAULT_MODES } from "../lib/rules.js";
import { PACKS, deferredPackTools, enabledPacks, findPack, packTools, packsForMode } from "../lib/packs.js";
import { apply } from "../lib/index.js";

let pass = 0;
let fail = 0;
const ok = (label, condition) => {
  if (condition) { pass += 1; console.log(`ok   ${label}`); }
  else { fail += 1; console.log(`FAIL ${label}`); }
};
const plugins = new URL("../../", import.meta.url);
const readPlugin = (name, file = "lib/index.js") => {
  const url = new URL(`${name}/${file}`, plugins);
  return existsSync(url) ? readFileSync(url, "utf8") : "";
};

const known = [
  "read", "write", "pwsh",
  "webshell_connect", "webshell_exec", "webshell_list", "webshell_db", "webshell_file",
  "ctf_challenge", "ctf_dispatch", "ctf_state", "ctf_steer",
  "redteam_finding_register", "redteam_context", "campaign_memory_write", "trace_recent",
  "nmap_portscan", "sqlmap_inject", "oob_probe", "asset_search", "asset_search_batch",
  "redteam_atlas_target", "redteam_coverage_mark",
  "subagent", "subagent_fork", "workflow", "attack_plan", "attack_gate",
  "netexec_scan", "crackmapexec_scan", "impacket_suite", "access_confirm", "memshell_cli",
  "tool_pack", "seatbelt_posture", "ad_export_ingest", "js_deobfuscate", "version_reproduce",
];

{
  const pentest = computeDeny("pentest", known, RULES);
  ok("pentest hides CTF tools", pentest.includes("ctf_steer"));
  ok("pentest hides webshell tools but not the pack entry", pentest.includes("webshell_exec") && !pentest.includes("tool_pack"));
  ok("pentest hides high-risk post-exploitation and unmanaged delegation",
    ["redteam_atlas_target", "redteam_coverage_mark", "netexec_scan", "crackmapexec_scan", "impacket_suite",
      "access_confirm", "memshell_cli", "campaign_memory_write", "trace_recent", "subagent", "workflow"].every((name) => pentest.includes(name)));
  ok("pentest retains current evidence, scan and OOB tools",
    ["redteam_finding_register", "redteam_context", "nmap_portscan", "sqlmap_inject", "oob_probe", "asset_search",
      "seatbelt_posture", "ad_export_ingest", "js_deobfuscate", "version_reproduce"].every((name) => !pentest.includes(name)));

  const codeAudit = computeDeny("code-audit", known, RULES);
  ok("code-audit hides webshell and CTF tools", codeAudit.includes("webshell_exec") && codeAudit.includes("ctf_state"));
  ok("code-audit retains shared evidence tools", !codeAudit.includes("redteam_finding_register") && !codeAudit.includes("trace_recent"));
  ok("code-audit retains host and scanner tools", !codeAudit.includes("read") && !codeAudit.includes("nmap_portscan")
    && !codeAudit.includes("seatbelt_posture") && !codeAudit.includes("ad_export_ingest")
    && !codeAudit.includes("js_deobfuscate") && !codeAudit.includes("version_reproduce"));
  ok("code-audit hides the pentest-only pack entry", codeAudit.includes("tool_pack"));

  const ctf = computeDeny("ctf-solver", known, RULES);
  ok("ctf-solver retains CTF tools", !ctf.includes("ctf_challenge"));
  ok("ctf-solver hides pentest-only tools while retaining the shared tool pack selector", ctf.includes("webshell_exec")
    && ctf.includes("seatbelt_posture") && ctf.includes("ad_export_ingest") && ctf.includes("js_deobfuscate")
    && ctf.includes("version_reproduce") && !ctf.includes("tool_pack"));

  const standard = computeDeny("", known, RULES);
  const standardNamed = computeDeny("standard", known, RULES);
  ok("standard and empty modes hide every Saker plugin tool",
    ["webshell_exec", "ctf_state", "tool_pack", "seatbelt_posture", "ad_export_ingest",
      "js_deobfuscate", "version_reproduce", "nmap_portscan", "sqlmap_inject", "oob_probe",
      "asset_search", "redteam_finding_register", "trace_recent"].every((name) =>
      standard.includes(name) && standardNamed.includes(name)));
  ok("standard mode retains host native tools", !standard.includes("read") && !standard.includes("pwsh"));
  ok("empty tool list is harmless", computeDeny("code-audit", [], RULES).length === 0);
  ok("deny output is stable, unique and sorted", (() => {
    const one = computeDeny("", known, RULES);
    const two = computeDeny("", known, RULES);
    return JSON.stringify(one) === JSON.stringify(two) && new Set(one).size === one.length
      && JSON.stringify(one) === JSON.stringify([...one].sort());
  })());
}

{
  ok("enabledRules defaults to every rule", enabledRules().length === RULES.length);
  const off = enabledRules({ webshell: false });
  ok("a rule can be disabled by id", off.length === RULES.length - 1 && !off.some((rule) => rule.id === "webshell"));
  const matched = matchByRule(["webshell_exec", "ctf_state", "read"], RULES);
  ok("matchByRule reports only matching groups", matched.get("webshell")?.length === 1 && matched.get("ctf")?.length === 1 && !matched.has("security"));
}

{
  const tools = [
    "webshell_connect", "webshell_exec", "nmap_portscan", "dirsearch_dirs", "ffuf_fuzz",
    "nuclei_scan", "afrog_scan", "sqlmap_inject", "katana_crawl", "gau_urls",
    "whatweb_fingerprint", "wafw00f_detect", "asset_search", "tls_probe", "tool_pack",
  ];
  const deferred = deferredPackTools("pentest", tools, PACKS);
  ok("pentest defers current scanner and fingerprint packs",
    ["nmap_portscan", "nuclei_scan", "whatweb_fingerprint"].every((name) => deferred.includes(name)));
  ok("retired WebShell tools are hidden by the defensive rule, not a product pack",
    !deferred.includes("webshell_exec") && computeDeny("pentest", known, RULES).includes("webshell_exec"));
  ok("pentest keeps the pack entry visible", !deferred.includes("tool_pack"));
  ok("code-audit gets no pentest pack filtering", deferredPackTools("code-audit", tools, PACKS).length === 0);
  ok("PACKS contains only supported product packs",
    PACKS.map((pack) => pack.id).join(",") === "asset-discovery,active-scan");
  ok("packs are scoped to pentest", packsForMode("pentest", PACKS).length === 2 && packsForMode("code-audit", PACKS).length === 0);
  ok("packs can be disabled by id", enabledPacks({ "active-scan": false }).length === PACKS.length - 1);
  ok("findPack rejects retired and unknown ids", findPack("webshell", PACKS) === null && findPack("nday", PACKS) === null);
  ok("retired WebShell installs still have a defensive hidden rule",
    RULES.find((rule) => rule.id === "webshell")?.modes.length === 1);
  ok("active-scan excludes fingerprint and asset tools",
    JSON.stringify(packTools(tools, findPack("active-scan", PACKS))) ===
      JSON.stringify(["afrog_scan", "dirsearch_dirs", "ffuf_fuzz", "gau_urls", "katana_crawl", "nmap_portscan", "nuclei_scan", "sqlmap_inject", "tls_probe"]));
}

{
  const coreKnown = [
    "redteam_context", "redteam_execution", "redteam_finding_register", "redteam_finding_update",
    "saker_assist", "saker_browser", "saker_component", "saker_material", "saker_role",
    "saker_test_module", "saker_workflow", "tool_pack",
    "redteam_task", "redteam_method", "redteam_checks", "redteam_research", "redteam_delivery",
  ];
  const denied = computeScenarioDeny("free", coreKnown);
  const expectedVisible = [
    "redteam_context", "redteam_execution", "redteam_finding_register", "redteam_finding_update",
    "saker_assist", "saker_browser", "saker_component", "saker_material", "saker_role",
    "saker_test_module", "saker_workflow",
  ];
  const retired = ["redteam_task", "redteam_method", "redteam_checks", "redteam_research", "redteam_delivery"];
  ok("free keeps every active core security capability visible",
    expectedVisible.every((name) => !denied.includes(name)));
  ok("free keeps retired bookkeeping tools out of the model surface",
    retired.every((name) => denied.includes(name)));
}

{
  const webshell = readPlugin("dsh-webshell-mgr");
  const webshellModes = /const ALLOWED_MODES = \[([^\]]*)\]/.exec(webshell);
  const webshellRule = RULES.find((rule) => rule.id === "webshell");
  ok("webshell rule mirrors the plugin allow-list",
    webshellModes !== null && JSON.stringify(webshellModes[1].split(",").map((item) => item.trim().replace(/['"]/g, "")).filter(Boolean))
      === JSON.stringify(webshellRule.modes));

  const ctfSource = readPlugin("dsh-ctf-observer");
  const ctfMode = /const MODE_ID = ["']([a-z-]+)["']/.exec(ctfSource);
  ok("CTF rule mirrors MODE_ID", ctfMode !== null && JSON.stringify([ctfMode[1]]) === JSON.stringify(RULES.find((rule) => rule.id === "ctf").modes));

  const securityRule = RULES.find((rule) => rule.id === "security");
  const parsedModes = (plugin, pattern) => {
    const source = readPlugin(plugin);
    const match = pattern.exec(source);
    return match ? match[1].split(",").map((item) => item.trim().replace(/['"]/g, "")).filter(Boolean) : null;
  }
  const redteamModes = parsedModes("dsh-redteam-results", /const MODES = \[([^\]]*)\]/);
  ok("redteam keeps competition registered while tool scope is free/cases only",
    JSON.stringify(redteamModes) === JSON.stringify(DEFAULT_MODES)
      && JSON.stringify(securityRule.modes) === JSON.stringify(["pentest", "code-audit"]));
  for (const plugin of ["dsh-campaign-memory", "dsh-trace-vault"]) {
    const modes = parsedModes(plugin, /const MODE_IDS = \[([^\]]*)\]/);
    ok(`${plugin} keeps the free/cases security surface`, securityRule.modes.every((mode) => modes?.includes(mode)));
  }
  ok("retired knowledge and Nday products are absent from active rules",
    !RULES.some((rule) => rule.prefixes.some((prefix) => /knowledge|nday/.test(prefix))));

  const competitionKnown = ["competition_challenge", "competition_answer", "competition_execution", "competition_knowledge",
    "redteam_execution", "redteam_checks", "project_document", "subagent"];
  const competitionDeny = computeScenarioDeny("competition", competitionKnown);
  ok("competition keeps challenge and answer tools visible",
    !competitionDeny.includes("competition_challenge") && !competitionDeny.includes("competition_answer")
      && !competitionDeny.includes("competition_execution"));
  ok("competition still hides free/project/redundant tools",
    competitionDeny.includes("redteam_execution") && competitionDeny.includes("project_document")
      && competitionDeny.includes("subagent") && competitionDeny.includes("competition_knowledge"));
}

{
  const toolNames = [
    "read", "nmap_portscan", "dirsearch_dirs", "ffuf_fuzz", "nuclei_scan", "afrog_scan",
    "sqlmap_inject", "katana_crawl", "gau_urls", "whatweb_fingerprint", "asset_search",
    "tls_probe", "ctf_state", "webshell_connect", "webshell_exec", "tool_pack", "redteam_context",
  ];
  const handlers = {};
  const registered = [];
  const layers = new Map();
  const deferredScanners = ["nmap_portscan", "dirsearch_dirs", "ffuf_fuzz", "nuclei_scan", "afrog_scan", "sqlmap_inject", "katana_crawl", "gau_urls", "tls_probe"];
  let scannerToolsReady = false;
  let layerId = 0;
  const denied = (name) => [...layers.values()].some((set) => set.has(name));
  const ctx = {
    tools: {
      schemas: () => toolNames.filter((name) => !deferredScanners.includes(name)).map((name) => ({ name })),
      register: (tool) => registered.push(tool),
    },
    logger: { info() {}, warn() {} },
    agentPresets: { composedPreset: () => "pentest" },
    agents: { get: (id) => id === "agent-pack-test" ? agent : undefined },
    on: (event, handler) => { handlers[event] = handler; },
  };
  apply(ctx, { log: false });
  const agent = {
    id: "agent-pack-test",
    ctx: {
      tools: {
        schemas: (scope) => scope === agent
          ? toolNames.filter((name) => !denied(name) && (scannerToolsReady || !deferredScanners.includes(name))).map((name) => ({ name }))
          : [],
        view: () => ({ restrictableNames: new Set(toolNames) }),
        restrict(filter) {
          const id = ++layerId;
          layers.set(id, new Set(filter.deny));
          return () => layers.delete(id);
        },
      },
    },
  };
  handlers["agent/created"]({ agent });
  ok("agent/created tolerates preset scanners arriving later", !deferredScanners.some(denied));
  scannerToolsReady = true;
  handlers["agent/inbox/inserted"]({ agent });
  ok("late tools are folded into the requested packs", deferredScanners.every(denied) && denied("whatweb_fingerprint") && denied("asset_search"));
  ok("core evidence and pack entry remain visible", !denied("redteam_context") && !denied("tool_pack"));

  const toolPack = registered.find((tool) => tool.name === "tool_pack");
  ok("tool_pack is registered", Boolean(toolPack));
  const assetLoaded = await toolPack.execute({ action: "load", pack: "asset-discovery" }, { agent });
  ok("asset discovery restores asset tools only", assetLoaded.ok && !denied("asset_search") && !denied("whatweb_fingerprint") && denied("nmap_portscan"));
  ok("asset discovery load returns the native tool names", Array.isArray(assetLoaded.tools) && assetLoaded.tools.includes("asset_search"));
  const assetLoadText = toolPack.output.render({ action: "load" }, { ok: true, pack: "asset-discovery", loaded: true, tools: assetLoaded.tools })[0].text;
  ok("load text says to call native tools instead of mcp_call",
    assetLoadText.includes("不要用 mcp_call") && assetLoadText.includes("asset_search"));
  await toolPack.execute({ action: "unload", pack: "asset-discovery" }, { agent });
  const scansLoaded = await toolPack.execute({ action: "load", pack: "active-scan" }, { agent });
  ok("active scan restores scanner tools", scansLoaded.ok && !denied("nmap_portscan") && !denied("nuclei_scan") && !denied("tls_probe"));
  const list = await toolPack.execute({ action: "list" }, { agent });
  ok("list reports supported packs and no retired Nday or WebShell pack",
    list.ok && list.packs.some((pack) => pack.id === "active-scan" && pack.loaded)
      && !list.packs.some((pack) => ["nday", "webshell"].includes(pack.id)));
  await toolPack.execute({ action: "unload", pack: "active-scan" }, { agent });
  toolNames.push("nuclei_scan_review_marker");
  handlers["tools/change"]();
  ok("tools/change refreshes restrictable names for a late matching tool", denied("nuclei_scan_review_marker"));
  handlers["tools/change"]();
  ok("tools/change remains idempotent for the same late tool", denied("nuclei_scan_review_marker"));
  toolNames.splice(toolNames.indexOf("nuclei_scan_review_marker"), 1);
  handlers["tools/change"]();
  ok("unregistering a late matching tool keeps its restriction", denied("nuclei_scan_review_marker"));
  toolNames.push("nuclei_scan_review_marker");
  handlers["tools/change"]();
  handlers["tools/change"]();
  ok("re-registering or shadowing the same late tool does not widen visibility", denied("nuclei_scan_review_marker"));
  toolNames.push("nuclei_scan_second_marker");
  handlers["tools/change"]();
  const lateLoaded = await toolPack.execute({ action: "load", pack: "active-scan" }, { agent });
  ok("both late markers become visible when active-scan is loaded",
    lateLoaded.ok && !denied("nuclei_scan_review_marker") && !denied("nuclei_scan_second_marker"));
  await toolPack.execute({ action: "unload", pack: "active-scan" }, { agent });
  ok("both late markers are hidden again after unload",
    denied("nuclei_scan_review_marker") && denied("nuclei_scan_second_marker"));
  handlers["agent/disposed"]({ agent });
  ok("agent disposal releases every filter", layers.size === 0);
}

{
  const handlers = {};
  let restrictCalls = 0;
  const names = ["read", "write", "nuclei_scan", "ctf_state", "tool_pack"];
  const agent = {
    id: "reentrant-agent",
    ctx: {
      tools: {
        schemas: () => names.map((name) => ({ name })),
        view: () => ({ restrictableNames: new Set(names) }),
        restrict() {
          restrictCalls += 1;
          if (restrictCalls > 50) throw new Error("recursive restrict");
          handlers["tools/change"]?.();
          return () => {};
        },
      },
    },
  };
  const ctx = {
    tools: { schemas: () => names.map((name) => ({ name })), register() {} },
    logger: { info() {}, warn() {} },
    agentPresets: { composedPreset: () => "pentest" },
    agents: { get: (id) => id === agent.id ? agent : undefined },
    on: (event, handler) => { handlers[event] = handler; },
  };
  let error;
  try { apply(ctx, { log: false }); handlers["agent/created"]({ agent }); }
  catch (failure) { error = failure; }
  ok("synchronous tools/change reentry is bounded", !error && restrictCalls > 0 && restrictCalls < 50);
}

{
  const handlers = {};
  let triggerSecond = false;
  let secondRegistered = false;
  let layerId = 0;
  const layers = new Map();
  const names = ["read", "write", "nuclei_scan", "ctf_state", "tool_pack"];
  const denied = (name) => [...layers.values()].some((set) => set.has(name));
  const agent = {
    id: "second-registration-agent",
    ctx: {
      tools: {
        schemas: () => names.map((name) => ({ name })),
        view: () => ({ restrictableNames: new Set(names) }),
        restrict(filter) {
          const id = ++layerId;
          layers.set(id, new Set(filter.deny));
          if (triggerSecond && !secondRegistered) {
            secondRegistered = true;
            names.push("nuclei_scan_second_marker");
            handlers["tools/change"]?.();
          }
          return () => layers.delete(id);
        },
      },
    },
  };
  const ctx = {
    tools: { schemas: () => names.map((name) => ({ name })), register() {} },
    logger: { info() {}, warn() {} },
    agentPresets: { composedPreset: () => "pentest" },
    agents: { get: (id) => id === agent.id ? agent : undefined },
    on: (event, handler) => { handlers[event] = handler; },
  };
  apply(ctx, { log: false });
  handlers["agent/created"]({ agent });
  names.push("nuclei_scan_review_marker");
  triggerSecond = true;
  handlers["tools/change"]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok("a second registration during refresh is folded into the same tool packs",
    secondRegistered && denied("nuclei_scan_review_marker") && denied("nuclei_scan_second_marker"));
}

{
  const handlers = {};
  const names = [
    "read", "pwsh", "saker_material", "saker_browser", "redteam_execution",
    "project_document", "competition_challenge", "tool_pack", "mcp_search",
  ];
  const scoped = names.slice(2);
  const layers = new Map();
  let layerId = 0;
  const denied = (name) => [...layers.values()].some((set) => set.has(name));
  let projected = "pentest";
  const agent = {
    id: "mode-switch-agent",
    session: { id: "mode-switch-agent", header: { agentPreset: "pentest" } },
    ctx: {
      tools: {
        schemas: () => names.map((name) => ({ name })),
        view: () => ({ restrictableNames: new Set(names) }),
        restrict(filter) {
          const id = ++layerId;
          layers.set(id, new Set(filter.deny));
          return () => layers.delete(id);
        },
      },
    },
  };
  const ctx = {
    tools: { schemas: () => names.map((name) => ({ name })), register() {} },
    logger: { info() {}, warn() {} },
    agentPresets: {
      presetForSession: () => projected,
      composedPreset: () => "pentest",
    },
    agents: { get: (id) => id === agent.id ? agent : undefined },
    on: (event, handler) => { handlers[event] = handler; },
  };
  apply(ctx, { log: false, packs: { "asset-discovery": false, "active-scan": false } });
  handlers["agent/created"]({ agent });
  ok("pentest keeps Saker tools visible on initial bind",
    scoped.every((name) => !denied(name)));
  projected = "standard";
  handlers["agent/inbox/inserted"]({ agent });
  ok("current standard projection hides every Saker tool despite frozen pentest header/composedPreset",
    scoped.every((name) => denied(name)) && !denied("read") && !denied("pwsh"));
  projected = "pentest";
  handlers["agent/inbox/inserted"]({ agent });
  ok("switching back to pentest releases the standard-mode restriction",
    scoped.every((name) => !denied(name)) && !denied("read"));
  handlers["agent/disposed"]({ agent });
  ok("mode switch layers are released on agent disposal", layers.size === 0);
}

{
  const source = readFileSync(new URL("../lib/index.js", import.meta.url), "utf8");
  ok("implementation only uses deny filters", /restrict\(\{\s*deny/.test(source) && !/restrict\(\{[^}]*allow/.test(source));
  ok("filter failures remain visible", /restrict 失败/.test(source) && /logger\?\.warn\?\./.test(source));
  ok("hot tool refresh failures remain visible", /工具变化后刷新失败/.test(source) && /tools\/change/.test(source));
  ok("binding is idempotent and disposed", /states\.has\(agent\.id\)/.test(source) && /agent\/disposed/.test(source));
  ok("tool-scope logs both to host logger and stdout", /logger\?\.info\?\./.test(source) && /console\.log\('\[tool-scope\] '/.test(source));
}

console.log(fail === 0 ? `\nall ${pass} tests passed` : `\n${fail} FAILED, ${pass} passed`);
process.exit(fail ? 1 : 0);
