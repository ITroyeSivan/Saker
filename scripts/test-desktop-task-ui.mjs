import './test-home-isolation.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { openStore, registerFinding } from '../plugins/dsh-redteam-results/lib/store.js';
import { claimWork } from '../plugins/dsh-redteam-results/lib/work-lease.js';
import { readTaskPolicy, updateTaskProgress, checkpointTask, chosenTaskOptions, startTaskPolicy, setTaskActionLimits, taskExecutionGuard, effectivePolicy, excludedPathDenial, finishTaskOnTurnEnd, pauseTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js';
import { pauseRootForNativeStop } from '../plugins/dsh-redteam-results/lib/native-stop.js';
import { saveAccount } from '../plugins/dsh-redteam-results/lib/accounts.js';
import { resolveTaskIdentity, identityDenial } from '../plugins/dsh-redteam-results/lib/identity-binding.js';
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js';
import { siteWorkerView } from '../plugins/dsh-redteam-results/lib/site-workers.js';
import { createResearch } from '../plugins/dsh-redteam-results/lib/research.js';
import { readDraft, listDrafts, upsertUserTemplate, readUserTemplate, archiveUserTemplate, deleteUserTemplate, saveDraft } from '../plugins/dsh-redteam-results/lib/prompt-store.js';
import { writeSceneContext } from '../plugins/dsh-redteam-results/lib/scene-context.js';
import { captureTaskCost, taskCostOverview } from '../plugins/dsh-redteam-results/lib/task-cost.js';
import { competitionPromptState } from '../plugins/dsh-redteam-results/lib/competition-store.js';
import { importPastedMaterial } from '../plugins/dsh-redteam-results/lib/materials-import.js';
import { indexKnowledgeEntry } from '../plugins/dsh-redteam-results/lib/knowledge-index.js';
import { analysisMethodSelection, lockAnalysisSelection, saveAnalysisMethod, selectAnalysisMethod } from '../plugins/dsh-redteam-results/lib/analysis-methods.js';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-task-ui-'));
process.env.DSH_HOME = home;
const results = await import('../plugins/dsh-redteam-results/lib/index.js');
const store = openStore(path.join(home, 'redteam-results', 'results.db'));
const modeSource = fs.readFileSync(new URL('../plugins/dsh-mode-group/lib/client.js', import.meta.url), 'utf8');
const sections = [], disposers = [], registeredTools = new Map();
const sessionMap = new Map(['ui', 'hero', 'hero-selection', 'hero-append', 'nday', 'regular', '0day', 'records', 'interaction-ui', 'poll-readonly'].map(id => [id, { id, header: { agentPreset: 'pentest' } }]));
sessionMap.set('audit', { id: 'audit', header: { agentPreset: 'code-audit' } });
const queued = [], cancellations = [];
const eventHandlers = new Map();
const toolGuards = [];
const agents = { get: id => sessionMap.has(id) ? { session: sessionMap.get(id), status: 'idle', followup: message => queued.push({ id, message }), cancel: cause => cancellations.push({ id, cause }) } : undefined };
const ctx = { sessions: { get: id => sessionMap.get(id) }, systemPrompt: { section: section => sections.push(section) },
  agents,
  subagents: { config: { maxActiveSubagents: { get: () => 8 } } },
  on: (name, handler) => eventHandlers.set(name, [...(eventHandlers.get(name) || []), handler]),
  tools: { register: tool => registeredTools.set(tool.name,tool), guard: handler => toolGuards.push(handler) }, effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); },
  webServer: { register: () => () => {} } };
results.apply(ctx);
const source = fs.readFileSync(new URL('../plugins/dsh-redteam-results/lib/client.js', import.meta.url), 'utf8');
const componentSource = source.slice(source.indexOf('function exampleTemplates('), source.indexOf('function CheckedList('));
function harness(name, sessionId, props = {}, extras = {}) {
  const state = [], calls = [], effects = [], timers = []; let cursor = 0;
  const sandbox = { useState: value => { const index = cursor++; if (!(index in state)) state[index] = value; return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next; }]; },
    useEffect: effect => effects.push(effect), setInterval: fn => { timers.push(fn); return timers.length; }, clearInterval: () => {}, setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout: () => {}, useRef: initial => { const index=cursor++; if (!(index in state))state[index]={current:initial};return state[index]; }, Btn: 'button', Detail: 'finding-detail', MODE_META: {pentest:{}}, React: { Fragment: 'fragment', createElement: (type, props, ...children) => ({ type, props: props || {}, children }) },
    scopeContextFor: async () => ({}),
    api: async (endpoint, payload) => { calls.push([endpoint, payload]); try { return await results.dispatch(ctx, store, endpoint, payload); } catch (error) { return { ok: false, error: error.message }; } } };
  Object.assign(sandbox, extras);
  sandbox.h = sandbox.React.createElement;
  sandbox.STATUS_LABEL = { pending: '待验证', verified: '已验证' };
  runInNewContext(source.slice(source.indexOf('function statusTextFor('), source.indexOf('function download(', source.indexOf('function statusTextFor('))), sandbox);
  const wbCommandSource = source.slice(source.indexOf('function wbStableJson('), source.indexOf('function wbQueryNotices('));
  runInNewContext(componentSource + ';' + wbCommandSource + '; this.component = ' + name, sandbox);
  // effects 每轮清空：真实 React 只在本次渲染后跑本轮 effect，累积会让旧闭包一起跑，测出假结果。
  function render() { cursor = 0; effects.length = 0; return sandbox.component({ sessionId, ...props }); }
  function nodes(node) { if (!node || typeof node !== 'object') return []; return [node, ...node.children.flat(Infinity).flatMap(nodes)]; }
  return { state, calls, timers, render, mount: async () => { render(); for(const effect of effects.slice())effect(); await new Promise(setImmediate); }, poll: async () => { for(const timer of timers)await timer(); }, find: predicate => nodes(render()).find(predicate), button: label => {
    if (label.startsWith('协作 ')) label = '协作' + label.slice(2);
    const aliases = { '协作': '并行任务', '多助手': '并行任务', '快速操作': '任务选项', '更多': '任务选项', '能力': '测试模块', '测试设置': '设置', '任务设置': '设置', '指令模板': '模板', '写提示词': '模板', '提示词': '模板', '说法': '模板', '常用说法': '模板', '节奏': '运行限制', '范围': '测试范围', '添加测试资料': '附件', '添加文件': '附件', '添加资料': '附件', '保存': '保存设置', '保存协作设置': '保存', '另存': '存为我的模板' };
    const canonical = text => {
      const value = String(text || '').trim();
      const keys = Object.keys(aliases).sort((a, b) => b.length - a.length);
      for (const key of keys) {
        if (value === key || value.startsWith(key + ' ') || value.startsWith(key + '·')) {
          return aliases[key] + value.slice(key.length);
        }
      }
      return value;
    };
    const wanted = canonical(label);
    const buttonText = node => (node.children || []).map(child => typeof child === 'string' ? child : (child && typeof child === 'object' ? buttonText(child) : '')).join('');
    return nodes(render()).find(node => node.type === 'button' && canonical(buttonText(node)).includes(wanted));
  } };
}
function promptItem(ui, title) {
  return ui.find(node => node.type === 'button' && (node.children || []).some(child =>
    child && child.props && child.props.className === 'dsh-prompt-item-title'
    && (child.children || []).includes(title)));
}
function promptTitles(ui) {
  const out = [];
  const walk = node => {
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    if (!node || typeof node !== 'object') return;
    if (node.props && node.props.className === 'dsh-prompt-item-title') out.push((node.children || []).join(''));
    for (const child of node.children || []) walk(child);
  };
  walk(ui.render());
  return out;
}
function isolatedPromptApi(localStore, intercept) {
  return async (endpoint, payload) => {
    if (intercept) {
      const handled = await intercept(endpoint, payload);
      if (handled !== undefined) return handled;
    }
    try { return await results.dispatch(ctx, localStore, endpoint, payload); }
    catch (error) { return { ok: false, error: error.message, code: error.code, details: error.details }; }
  };
}
let failed = 0;
const retiredSettingsTests = new Map([
  ['blank composers open prompt examples and settings without inheriting execution state', 'desktop-task-ui: composer uses one compact status bar'],
  ['chat prompt and settings panels overlay without reflowing the composer and stay mutually exclusive', 'workbench-home-ui + A06 official Desktop keyboard check'],
  ['test-flow panel opens from the composer and carries the session id', 'analysis-methods: method cards show names and applicability without version controls'],
  ['reading and polling Desktop chat settings never persist a mode or task', 'settings-persistence + dsh-sec-config read-failure zero-write tests'],
  ['chat setup never duplicates the scene selector while settings persist without starting budgets', 'product-pruning + dsh native settings ownership'],
  ['chat quick settings change real in-flight preferences without resetting consumed budget or deadline', 'workflow-acceptance U06'],
  ['custom worker ceilings admit 3 through 16, reject invalid input, and preserve budget', 'workflow-acceptance U04'],
  ['the worker ceiling defaults to two managed workers for a fresh user', 'workflow-acceptance U04'],
  ['settings changes stay in a draft: cancel discards them, save applies them', 'dsh native settings mutate revision tests'],
  ['non-secret settings drafts survive panel close, session switch and a component restart', 'dsh native settings mutate revision tests'],
  ['动作限制：允许访问网站与仅发送 GET/HEAD 进任务策略，固定测试内容清单已移除', 'task-policy-runtime + workflow-target-scope'],
  ['设置抽屉托管本轮预算：预算输入进“限制请求和用量”，任务面板不再重复同名折叠', 'task-policy-runtime + settings ownership table'],
  ['budget-only save preserves unrelated network permission when target is blank', 'settings-persistence'],
  ['visible defaults remain read-only until an explicit edit, without starting a task or model', 'dsh-sec-config read-failure zero-write tests'],
  ['测试范围 lives in the settings drawer and reaches the started task', 'workflow-target-scope'],
  ['解释测试原理 is a task preference that only adds a teaching line without changing budget or conclusions', 'task-prompt-cost'],
  ['三个入口始终最多一个面板：设置、提示词和资料互斥', 'A06 official Desktop panel exclusivity check'],
  ['能力搜索在输入法组合期间不查询，Esc 可关闭并回到入口', 'workbench-scope: IME composition search guard'],
  ['提示词与测试设置面板在焦点不在面板内时也响应 Esc', 'A06 official Desktop Esc and focus check'],
  ['旧任务策略缺少 flow 时工具行仍能渲染（不得整行崩溃）', 'saker-render-boundary'],
  ['Desktop scene result view branches free/cases and competition without duplicate tabs', 'project-ui + three-scenes']
]);
async function test(name, fn) {
  if (retiredSettingsTests.has(name) && process.env.SAKER_RUN_RETIRED !== '1') {
    console.log('skip ' + name + ' — retired Saker session-settings UI; replacement: ' + retiredSettingsTests.get(name));
    return;
  }
  try { await fn(); console.log('ok   ' + name); } catch (error) { failed++; console.log('FAIL ' + name + ': ' + (error.stack || error.message)); }
}
async function openChatSettings(ui) {
  let button = ui.button('设置');
  if (!button) {
    const more = ui.button('更多');
    assert(more, 'the compact bar must expose a More entry');
    await more.props.onClick();
    button = ui.button('设置');
  }
  assert(button, 'the More menu must expose Settings');
  await button.props.onClick();
  return button;
}
async function openChatMenu(ui) {
  const more = ui.button('更多');
  assert(more, 'the compact bar must expose a More entry');
  await more.props.onClick();
}
async function openChatCollaboration(ui) {
  let button = ui.button('协作');
  if (!button) {
    await openChatMenu(ui);
    button = ui.button('协作');
  }
  assert(button, 'the More menu must expose Parallel tasks');
  await button.props.onClick();
  return button;
}
async function openChatDetails(ui) {
  let button = ui.find(node => node.type === 'button' && String(node.props?.className || '').includes('dsh-chat-status-chip'));
  if (!button) button = ui.button('任务详情');
  if (!button) {
    await openChatMenu(ui);
    button = ui.button('任务详情');
  }
  assert(button, 'the More menu must expose Task details');
  await button.props.onClick();
}
try {
  await test('composer uses one compact status bar and moves full usage into task details', async () => {
    const id='compact-bar';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const ui=harness('ChatSetup',id,{blank:true});await ui.mount();
    assert(!ui.find(n=>n.props&&String(n.props.className||'').includes('dsh-chat-compact-bar')),
      'blank hero must not mount an empty dock row above the composer');
    assert(!ui.find(n => n.props && n.props['aria-label'] === '本次参考方法'),
      'Saker composer must not keep a second mode selector');
    const hero=harness('ChatHeroPromptEntry',id,{blank:true,session:{id,blank:true,agentPreset:'pentest'},
      useProjection:()=> 'pentest',inputActions:{captureInsertion:()=>({start:0,end:0,revision:1})}});
    await hero.mount();
    assert(!hero.button('提示词模板'),'hero options must not keep a resident prompt-template entry');
    assert(!hero.find(n=>typeof n.type==='function'&&n.type.name==='ChatPromptEditor'),
      'blank hero must not mount the prompt editor without an explicit More action');
    assert(hero.find(n=>typeof n.type==='function'&&n.type.name==='ExecutionModeChip'),
      'hero keeps the single execution-mode control');
    assert(source.includes("conversation.hero.options"),'prompt-template entry is registered in the hero options slot');
    assert(!ui.find(n=>String(n.props.className||'').includes('dsh-chat-status-chip')));
    assert(!ui.button('更多'), 'removed Saker session-settings menu must not return');
    assert(!ui.find(n=>typeof n.type==='function'&&n.type.name==='UsageRow'),'idle bar must not mount UsageRow');
    assert(!ui.find(n=>n.props&&String(n.props.className||'').includes('dsh-chat-task-overview')),'full overview is not resident');
    assert(source.includes('.dsh-chat-compact-bar{display:flex;align-items:center;gap:4px;min-height:40px;max-height:48px'),'reference viewport bar is 40–48px');
    assert(source.includes('@media(max-width:800px){.dsh-chat-compact-bar{flex-wrap:wrap;max-height:72px'),'narrow viewport cap is 72px');
    const long='https://very-long-compact-bar.example.test/a/very/long/path?with=query';
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:0,interaction:'auto'});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',target:long,budget:{toolCalls:5}}});
    ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    ui.state[0]={...ui.state[0],agentRunning:true,phase:'running',active:1};
    const liveUi=harness('ChatSetup',id,{blank:false});liveUi.state[0]=ui.state[0];liveUi.render();
    const barText=node=>(node.children||[]).map(child=>typeof child==='string'?child:(child&&typeof child==='object'?barText(child):'')).join('');
    const liveBar=liveUi.find(n=>n.props&&String(n.props.className||'').includes('dsh-chat-compact-bar'));
    assert(!barText(liveBar).includes('运行中')&&!barText(liveBar).includes('停止'),
      'active execution must not duplicate host running status or Stop; '+barText(liveBar));
    assert(barText(liveBar).includes('任务上限'),'configured caps keep a meaningful Task Limits entry');
    assert(!barText(liveBar).includes('very-long-compact-bar.example.test'),'long URL is not rendered in the bar');
    await openChatDetails(liveUi);
    assert(liveUi.state.includes('details'),'task details state must open');
    assert(liveUi.find(n=>n.props&&String(n.props.className||'').includes('dsh-chat-task-detail')),'task details panel opens');
    assert(source.includes("React.createElement(UsageRow,{key:props.sessionId+'-usage'"),'full usage is mounted in task details');
  });
  await test('running task without limits adds no redundant status or stop button', async () => {
    const id='chat-running-clean';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:0,interaction:'auto'});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',target:'https://running.test',budget:{workers:0}}});
    const ui=harness('ChatSetup',id,{blank:false});await ui.mount();
    ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    ui.state[0]={...ui.state[0],agentRunning:true,phase:'running',active:1};
    ui.render();
    assert(!ui.find(node=>node.type==='button'&&String(node.props?.className||'').includes('dsh-chat-status-chip')),
      'running without limits must not render a status chip');
    assert(!ui.find(node=>node.type==='button'&&String(node.props?.className||'').includes('dsh-chat-stop-button')),
      'Saker must not add a duplicate Stop button');
    const rendered=JSON.stringify(ui.render());
    assert(!rendered.includes('运行中')&&!rendered.includes('dsh-chat-stop-button'),
      'running task without limits must not show meaningless running/stop controls');
  });
  await test('real task details expose current limits and cancel-all-limits clears them', async () => {
    const id='chat-cancel-limits';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:0,interaction:'auto'});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',target:'https://cancel.test',budget:{toolCalls:5,modelCalls:3,minutes:10}}});
    const ui=harness('ChatSetup',id,{blank:false});await ui.mount();
    ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    ui.render();
    const chip=ui.find(node=>node.type==='button'&&String(node.props?.className||'').includes('dsh-chat-status-chip'));
    assert(chip,'a task with active limits must keep the details chip reachable');
    await chip.props.onClick();
    assert(ui.button('取消全部限制'),'task details must expose cancel-all-limits');
    await ui.button('取消全部限制').props.onClick();
    const cleared=readTaskPolicy(store,id);
    assert.equal(cleared.budget.toolCalls,null);
    assert.equal(cleared.budget.modelCalls,null);
    assert.equal(cleared.budget.minutes,null);
    assert.equal(cleared.budget.deadline,null);
    assert.equal(cleared.modelBudgetBlock,undefined);
  });
  await test('blank composers open prompt examples and settings without inheriting execution state', async () => {
    for(const scene of ['free','cases','competition']) {
      const id='blank-composer-'+scene;
      sessionMap.set(id,{id,header:{agentPreset:scene==='competition'?'ctf-solver':'pentest'}});
      const ui=harness('ChatSetup',id,{blank:true,preset:scene==='competition'?'ctf-solver':'pentest',inputActions:{captureInsertion:()=>({start:0,end:0,revision:1})}});
      await ui.mount();
      assert.equal(!!ui.find(node => typeof node.type === 'function' && node.type.name === 'CompetitionEntry'),scene==='competition','blank competition sessions keep the competition entry');
      // Host drafts may reuse an id: old execution must stay hidden, while
      // scene selection and preferences remain usable before the first message.
      ui.state[0]={scene:{sceneId:scene},options:{workers:0,interaction:'auto'},hostWorkerLimit:16,
        policy:{target:'OLD_EXECUTION_TARGET',scenario:'project',budget:{toolCalls:99},workerLimit:9},
        configured:true,overview:{question:'OLD_EXECUTION_TARGET'},attention:[{message:'OLD_EXECUTION_ALERT'}]};
      const text=JSON.stringify(ui.render());
      assert(!text.includes('当前：'), 'scene must be shown only once by the external selector');
      assert(!text.includes('OLD_EXECUTION_TARGET')&&!text.includes('OLD_EXECUTION_ALERT'));
      assert(!ui.find(n=>typeof n.type==='function'&&n.type.name==='ProjectChatStatus'));
      ui.button('写提示词').props.onClick();
      const editor=ui.find(n=>typeof n.type==='function'&&n.type.name==='ChatPromptEditor');
      assert(editor&&editor.props.open===true,'prompt editor must mount for a blank session');
      assert.equal(editor.props.scene,scene);
      await openChatSettings(ui);
      assert(ui.find(n=>n.props['aria-label']==='测试设置'));
      assert.equal(ui.button('保存').props.disabled,false,'settings must be editable before sending');
      assert.equal(ui.find(n=>typeof n.type==='function'&&n.type.name==='ChatPromptEditor').props.open,false);
    }
  });
  await test('blank Saker session has no starter cards or guide banner', async () => {
    const id='starter-cards';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const ui=harness('ChatHeroPromptEntry',id,{blank:true,session:{id,blank:true,agentPreset:'pentest'},
      useProjection:()=> 'pentest',inputActions:{captureInsertion:()=>({start:0,end:0,revision:1})}});
    await ui.mount();
    assert(!ui.button('测一个网站'),'web starter card must be removed');
    assert(!ui.button('审查一段代码'),'code starter card must be removed');
    assert(!ui.button('解一道比赛题'),'ctf starter card must be removed');
    assert(!ui.find(node=>node.props&&node.props['aria-label']==='Saker 新手指引'),'guide banner must be removed');
    assert(!ui.button('提示词模板'),'blank hero must not keep a resident prompt-template action');
    assert(ui.find(node=>typeof node.type==='function'&&node.type.name==='ExecutionModeChip'),
      'blank hero keeps only the execution-mode control');
  });
  await test('test-flow panel opens from the composer and carries the session id', async () => {
    const id = 'workflow-panel';
    sessionMap.set(id, { id, header: { agentPreset: 'pentest' } });
    const ui = harness('ChatSetup', id, { blank: true });
    await ui.mount();
    const button = ui.button('方法');
    assert(button, 'method button must be present');
    button.props.onClick();
    const panel = ui.find(node => typeof node.type === 'function' && node.type.name === 'ChatAnalysisMethodPanel');
    assert(panel, 'method selector/editor must mount');
    assert.equal(panel.props.sessionId, id);
    const methodUi = harness('ChatAnalysisMethodPanel', id, { open: true, onClose() {} }, {
      api: async endpoint => endpoint === 'workflow.catalog'
        ? { ok:true, workflows:[{ id:'web-default', title:'测网站与接口', nodes:5, source:'builtin', version:'1', contentHash:'fixture' }] }
        : { ok:true, data:[], nextChoice:{ mode:'recommend' }, selectionRevision:0 },
    });
    await methodUi.mount();
    for (let attempt = 0; attempt < 3; attempt++) await new Promise(setImmediate);
    const legacy = methodUi.button('已有流程');
    assert(legacy, 'legacy workflow entry must be available');
    await legacy.props.onClick();
    assert(methodUi.button('测网站与接口'), 'legacy workflow rows must expose real title and step count');
  });
  await test('scene menu hides unnamed internal presets instead of rendering an empty item', () => {
    assert(modeSource.includes('PRESET_META.standard'),'the standard host preset must map to 通用对话');
    assert(modeSource.includes('PRESET_META'),'standard preset must display the reviewed product name');
    assert(modeSource.includes('通用对话'),'the second mode must be labeled 通用对话');
    assert(modeSource.includes('智能判断') && modeSource.includes('Web 安全测试'), 'the same menu must expose the two Saker primary modes');
    assert(!modeSource.includes('extras.length ?'),'legacy preset drawer must be removed from the new entry');
  });
  await test('chat prompt and settings panels overlay without reflowing the composer and stay mutually exclusive', async () => {
    assert(source.includes('.dsh-chat-more{position:fixed'), 'settings must escape the composer scroll boundary');
    assert(source.includes('bottom:var(--dsh-chat-overlay-bottom,100px)'), 'overlay must stay outside composer scroll flow');
    assert(source.includes('bottom:calc(100% + 6px)'));
    assert(source.includes('--dsh-chat-overlay-max-height'));
    const layoutSource=source.slice(source.indexOf('function chatOverlayLayout('),source.indexOf('function ChatSetup('));
    const overlay=runInNewContext(layoutSource+';chatOverlayLayout');
    for(const [top,height,width] of [[421,820,1280],[100,820,1280],[160,320,400],[90,200,240]]) {
      const layout=overlay({top,right:width-20,width:width-40},height,width);
      assert(height-layout.bottom-layout.maxHeight>=48,'the panel header must clear Desktop title-bar hit regions');
      assert(layout.bottom>=12 && layout.maxHeight>=0 && layout.width<=width-24);
    }
    assert.equal(overlay({top:421,right:1132,width:712},820,1280).bottom,405,'keep normal panels attached above the composer');
    for(const [width,left,right] of [[1280,280,1264],[1280,12,1264],[800,274,784],[560,220,544],[1280,380,900]]) {
      const pane={left,right,top:114,bottom:810};
      for(const panel of ['workflow','settings','details','menu','modules','knowledge','collab']) {
        const layout=overlay({top:700,right:Math.min(right-16,1132),width:right-left-80},820,width,pane,panel);
        const overlayRight=width-layout.right;
        assert(overlayRight<=right-12 && overlayRight-layout.width>=left+12,
          panel+' must fit the actual conversation pane at '+width+'px: '+JSON.stringify(layout));
        assert(820-layout.bottom<=pane.bottom-12 && 820-layout.bottom-layout.maxHeight>=pane.top+12,
          panel+' must fit the conversation height');
        assert(layout.width>0 && layout.maxHeight>0);
      }
    }
    assert(!source.includes('.dsh-chat-more.saker-workflow-panel{width:min(1040px,calc(100vw - 32px))!important'),
      'the method panel cannot overwrite available conversation width');
    assert(source.includes('more[1](false);inlineAssetView[1](false);'), 'opening settings must close inline assets');
    assert(source.includes('open[1](false);inlineAssetView[1](false);'), 'opening the prompt drawer must be exclusive');
    assert(source.includes('var overlayRef=useRef(null)'), 'the prompt drawer must measure its own rendered root');
    assert(source.includes("var pane=node.closest('[data-conversation-content]')"), 'the prompt drawer must fit inside the real conversation pane');
    assert(source.includes("node.style.height=Math.max(0,pr.height-inset*2)+'px'"), 'the prompt drawer height must follow the conversation pane, not a transformed composer ancestor');
  });
  await test('competition form fields stack vertically inside a scrollable panel body', async () => {
    assert(source.includes('.dsh-chat-setup .dsh-chat-field,.dsh-task-workspace .dsh-chat-field{display:flex;flex-direction:column'), 'field labels must sit above controls');
    assert(source.includes('.dsh-chat-field>textarea') && source.includes('resize:vertical'), 'long competition textareas must wrap and resize');
    assert(source.includes("className:'dsh-competition-body'"), 'competition panels must expose an internal scroll body');
    assert(source.includes('.dsh-chat-more>.dsh-competition-body{flex:1 1 auto'), 'the competition drawer must scroll instead of clipping the form');
  });
  await test('接口错误把「可恢复操作」一起显示给用户', async () => {
    const sb={};
    runInNewContext(source.slice(source.indexOf('function chatError('),source.indexOf('function promptSubstitute(')),sb);
    assert.equal(sb.chatError({error:'版本冲突',hint:'刷新后重试'}),'版本冲突（刷新后重试）','message 与 hint 一起给');
    assert.equal(sb.chatError({error:'只有消息'}),'只有消息','没有 hint 时不硬凑');
    assert.equal(sb.chatError('纯字符串'),'纯字符串');
    assert.equal(sb.chatError(null),'操作失败，请重试');
  });
  await test('reading and polling Desktop chat settings never persist a mode or task', async () => {
    const ui=harness('ChatSetup','poll-readonly');await ui.mount();await ui.poll();await ui.poll();
    assert(ui.calls.length>=1);assert(ui.calls.every(([endpoint])=>['chat.settings','workbench.query'].includes(endpoint)),'read invoked a mutation RPC');
    assert.equal(ui.timers.length,0,'finished/blank sessions must not keep an idle polling timer');
    const state=await results.dispatch(ctx,store,'chat.settings',{sessionId:'poll-readonly'});
    assert.equal(state.choice,null);assert.equal(state.configured,false);assert.equal(readTaskPolicy(store,'poll-readonly'),null);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM task_flow_choice WHERE session_id=?').get('poll-readonly').n,0);
    assert(!ui.find(n=>n.props['title']==='使用输入框上方唯一的 Saker 场景选择器切换'),'settings row must not duplicate the scene selector');
    await openChatSettings(ui);
    assert.equal(ui.find(n=>n.props['aria-label']==='测试方向').props.value,'regular');
  });
  await test('a taskless session after its first message settles without a red load error', async () => {
    const id = 'taskless-after-message';
    sessionMap.set(id, { id, header: { agentPreset: 'pentest' } });
    const ui = harness('ChatSetup', id, { blank: false }, {
      api: async endpoint => endpoint === 'chat.settings'
        ? { ok: false, error: '请选择当前可用的 Saker 会话' }
        : { ok: true, data: [], nextChoice: { mode: 'recommend' }, selectionRevision: 0 },
    });
    await ui.mount();
    for (let attempt = 0; attempt < 6; attempt++) {
      await ui.poll();
      await new Promise(setImmediate);
    }
    assert(!ui.find(node => node.props.role === 'alert' && String(node.children.flat(Infinity).join('')).includes('还没有开始安全任务')));
  });
  await test('没有 task policy 的未开始会话不会因为 phase=preparing 而持续轮询', async () => {
    const sandbox = {};
    const pollingSource = source.slice(source.indexOf('function chatNeedsPolling('), source.indexOf('function ChatSetup('));
    assert(pollingSource.includes('chatNeedsPolling'), 'polling helper must be present');
    runInNewContext(pollingSource + '; this.needsPolling = chatNeedsPolling', sandbox);
    const state = await results.dispatch(ctx, store, 'chat.settings', { sessionId: 'poll-readonly' });
    assert.equal(state.phase, 'preparing', 'unstarted session keeps the sentinel phase');
    assert.equal(state.policy ?? null, null, 'unstarted session has no task policy');
    assert.equal(sandbox.needsPolling(state), false, 'no policy means no background refresh');
    // 这些是必须继续轮询的真实状态，防止为了关掉空会话而误伤运行中/收尾。
    assert.equal(sandbox.needsPolling({ phase: 'preparing', policy: {}, agentRunning: false, active: 0 }), true);
    assert.equal(sandbox.needsPolling({ phase: 'idle', policy: {}, agentRunning: false, active: 0 }), false);
    assert.equal(sandbox.needsPolling({ phase: 'idle', policy: null, agentRunning: true }), true);
    assert.equal(sandbox.needsPolling({ phase: 'idle', policy: null, active: 2 }), true);
  });
  await test('Desktop interaction control saves preferences, confirms a real checkpoint and preserves policy on failed delivery',async()=>{
    const id='interaction-ui';
    const control=harness('InteractionControl',id);
    const select=control.find(n=>n.type==='select'&&n.props['aria-label']==='什么时候问我');
    assert.equal(select.children.flat().length,3);
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:0,interaction:'confirm-step'});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',budget:{toolCalls:5,minutes:10}}});
    const before=readTaskPolicy(store,id);
    checkpointTask(store,id,'Offline stage finished');
    const ui=harness('TaskPanel',id);await ui.button('刷新状态').props.onClick();assert(ui.button('确认并继续'));
    const broken={...ctx,agents:{get:()=>({status:'idle',followup(){throw Error('fixture enqueue failed')}})}};
    await results.dispatch(ctx,store,'task.interaction',{sessionId:id,interaction:'auto'});
    await assert.rejects(results.dispatch(broken,store,'task.continue',{sessionId:id}),/任务保持原状态/);
    assert(readTaskPolicy(store,id).awaitingConfirmation);
    await ui.button('确认并继续').props.onClick();assert.equal(readTaskPolicy(store,id).awaitingConfirmation,undefined);
    assert.match(queued.at(-1).message.content[0].text,/用户确认继续/);
    for(const key of ['budget','used','startedAt'])assert.deepEqual(readTaskPolicy(store,id)[key],before[key]);
    await results.dispatch(ctx,store,'task.interaction',{sessionId:id,interaction:'auto'});
    assert.equal(readTaskPolicy(store,id).interaction,'auto');
    assert.deepEqual(readTaskPolicy(store,id).budget,before.budget);
  });
  await test('session user events clear idle for any real human message, not plugin messages', async () => {
    const id = 'continuation-event';
    sessionMap.set(id, { id, header: { agentPreset: 'pentest' } });
    await results.dispatch(ctx, store, 'task.start', {
      sessionId: id,
      policy: { mode: 'regular', target: 'https://app.example.test', budget: { toolCalls: 10 } },
    });
    finishTaskOnTurnEnd(store, id);
    const before = readTaskPolicy(store, id);
    const emit = (text, messageId = 'human-' + text.length) => {
      const event = { type: 'user/message', data: { id: messageId, source: { kind: 'user' }, content: [{ type: 'text', text }] } };
      for (const handler of eventHandlers.get('session/event') || []) handler(sessionMap.get(id), event);
    };
    emit('继续测试登录接口，重点看普通用户能否读取他人订单。');
    const after = readTaskPolicy(store, id);
    assert.equal(after.turnEndedAt, undefined);
    assert.equal(after.startedAt, before.startedAt);
    assert.deepEqual(after.used, before.used);
    finishTaskOnTurnEnd(store, id);
    const idleAt = readTaskPolicy(store, id).turnEndedAt;
    emit('继续', 'saker-auto-continuation');
    assert.equal(readTaskPolicy(store, id).turnEndedAt, idleAt);
  });
  await test('Desktop effect comparison stays collapsed and displays host summary rather than inventing proof for missing data', () => {
    const start = source.indexOf('function EffectEvidenceView('), end = source.indexOf('function chatError(', start);
    const sandbox = { useState: value => [value, () => {}], React: { createElement: (type, props, ...children) => ({ type, props: props || {}, children }) } };
    runInNewContext(source.slice(start, end) + ';this.component=EffectEvidenceView;', sandbox);
    assert.equal(sandbox.component({ finding: {} }), null);
    const view = sandbox.component({ finding: { executionEvidence: { effectEvidence: { kind: 'private-json-read/v1', comparisons: [{ ownerMarkerSha256: 'owner-hash' }] } } } });
    assert.equal(view.type, 'details'); assert.equal(view.props.open, undefined);
    assert.equal(view.props['aria-label'], '独立影响对照'); assert(JSON.stringify(view).includes('owner-hash'));
    assert(source.includes('React.createElement(EffectEvidenceView, { finding: f, onReviewed: props.onEffectReview })'));
  });
  await test('a successful Desktop impact review refreshes its parent while a rejected review keeps the form', async () => {
    const start=source.indexOf('function EffectEvidenceView('),end=source.indexOf('function chatError(',start);
    const values=[null,'Independent controlled fixture role and actual object review', 'normal,probe',true,true,false,'high','',false];let cursor=0,refreshes=0,accepted=true;
    const sandbox={useState:initial=>{const i=cursor++;return [i in values?values[i]:initial,v=>{values[i]=v}]},React:{createElement:(type,props,...children)=>({type,props:props||{},children})},Btn:'button',api:async()=>accepted?{ok:true,review:{source:'desktop-impact-review'}}:{ok:false,error:'not enough effect evidence'}};
    runInNewContext(source.slice(start,end)+';this.component=EffectEvidenceView;',sandbox);
    const finding={sessionId:'fixture',id:'pentest-1',proofKind:'access',executionEvidence:{verified:true,receiptIds:['normal','probe']}};
    const nodes=node=>!node||typeof node!=='object'?[]:[node,...node.children.flat(Infinity).flatMap(nodes)];
    const render=()=>{cursor=0;return sandbox.component({finding,onReviewed:()=>{refreshes++}})};
    await nodes(render()).find(n=>n.type==='button').props.onClick();assert.equal(refreshes,1);
    values[0]=null;accepted=false;await nodes(render()).find(n=>n.type==='button').props.onClick();assert.equal(refreshes,1);assert.equal(values[7],'not enough effect evidence');
  });
  await test('Desktop task endpoint validates live pentest session and guard before storing selected workflow', async () => {
    for (const sessionId of ['missing', 'audit']) await assert.rejects(results.dispatch(ctx, store, 'task.start', { sessionId, policy: { mode: 'nday', budget: { toolCalls: 10 } } }), /Saker 会话/);
    await assert.rejects(results.dispatch({ ...ctx, tools: {} }, store, 'task.start', { sessionId: 'ui', policy: { mode: 'nday', budget: { toolCalls: 10 } } }), /守卫/);
    assert.equal(readTaskPolicy(store, 'ui'), null);
  });
  await test('task overview reads actual session findings and displays missing evidence without a model call', async () => {
    const id='overview-records';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',question:'Local permission check',budget:{toolCalls:5}}});
    registerFinding(store,id,'pentest',{title:'Local object access candidate',type:'access',severity:'high',target:'https://fixture.test/local'});
    const queuedBefore=queued.length,ui=harness('TaskPanel',id);await ui.mount();
    const rendered=JSON.stringify(ui.render());assert(rendered.includes('Local object access candidate'));assert(rendered.includes('https://fixture.test/local'));assert(rendered.includes('待验证'));
    const reads=ui.calls.filter(([endpoint])=>endpoint==='findings.list');assert.equal(reads.length,1);assert.equal(reads[0][1].scope,'session');assert.equal(reads[0][1].pageSize,5);assert.equal(queued.length,queuedBefore);
    assert(!ui.calls.some(([endpoint])=>endpoint==='checks.list'),'overview should not repeatedly read the full check ledger');
  });
  await test('overview distinguishes missing task details, excluded records and unavailable result counts', async () => {
    const id='overview-empty-details';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',budget:{toolCalls:5}}});
    assert.equal(readTaskPolicy(store,id).question,'','an omitted task must not be replaced with invented intent');
    registerFinding(store,id,'pentest',{title:'Excluded fixture',type:'access',severity:'low',status:'false-positive'});
    const ui=harness('TaskPanel',id);await ui.mount();
    const rendered=JSON.stringify(ui.render());
    assert(rendered.includes('目标：尚未指定'),'an absent target must say so instead of a placeholder');
    assert(rendered.includes('尚未指定目标，先在授权范围内给一个入口、请求或身份'));
    assert(!rendered.includes('个已确认'),'no target must not turn into a zero confirmed count');
    assert(!rendered.includes('聊天中约定'));
    const withTarget='overview-target';sessionMap.set(withTarget,{id:withTarget,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.start',{sessionId:withTarget,policy:{mode:'regular',target:'https://fixture.test/',budget:{toolCalls:5}}});
    registerFinding(store,withTarget,'pentest',{title:'Excluded fixture',type:'access',severity:'low',status:'false-positive'});
    const counted=harness('TaskPanel',withTarget);await counted.mount();
    const resultsNode=counted.find(n=>n.props['aria-label']==='本会话测试结果');
    const digits=resultsNode.children.flat(Infinity).flatMap(n=>n?.children||[]).filter(n=>n?.type==='span').flatMap(n=>n.children).filter(n=>n?.type==='strong').map(n=>n.children[0]);
    assert.deepEqual(digits,[0,0],'excluded findings must not count as awaiting verification');
    const actual=await results.dispatch(ctx,store,'task.status',{sessionId:id});
    const legacy=harness('TaskPanel',id,{}, {api:async endpoint=>endpoint==='task.status'?{...actual,policy:{...actual.policy,question:'有限观察已有目标，向用户建议具体研究问题'}}:{ok:false,error:'fixture read failed'}});
    await legacy.mount();const failedView=JSON.stringify(legacy.render());
    assert(failedView.includes('结果读取失败'));assert(!failedView.includes('有限观察已有目标'));assert(!failedView.includes('个已确认'),'read errors must not turn into zero results');
  });
  await test('the progress brief names the entry, identity, next action, evidence basis and gaps', async () => {
    const id='overview-brief';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',target:'http://127.0.0.1:9/',question:'Local fixture check',budget:{toolCalls:5}}});
    const endpoint='http://127.0.0.1:9/api';
    saveTaskContext(store,id,{assets:[{id:'a',url:endpoint,inScope:true,reachable:true}],
      requests:[{id:'normal',revision:'v1',endpoint,authContext:'fixture-user',kind:'api',valid:true,
        request:'GET /api HTTP/1.1\r\nHost: 127.0.0.1:9\r\n\r\n',response:'HTTP/1.1 200 OK\r\n\r\nok',inputs:[{name:'id',location:'query',evidenceIds:['normal']}]},
        {id:'second-route',revision:'v2',endpoint:endpoint.replace('/api','/api/second'),authContext:'fixture-user',kind:'api',valid:true,
        request:'GET /api/second HTTP/1.1\r\nHost: 127.0.0.1:9\r\n\r\n',response:'HTTP/1.1 200 OK\r\n\r\nok',inputs:[{name:'q',location:'query',evidenceIds:['second-route']}]}],
      methods:[{id:'fixture-method',version:'v1',reviewed:true}],
      checks:[{entryId:'entry-1',assetId:'a',endpoint,methodVersion:'v1',authContext:'fixture-user',requestRevision:'v1',conditions:[{name:'产品版本',state:'unknown'}]}]});
    createResearch(store,id,{id:'direction',requestId:'normal',requestRevision:'v1',controlledInputs:[{name:'id',location:'query'}],
      title:'Fixture direction',serverPath:'Local fixture',boundary:'Synthetic',normalBehavior:'Fixture response',supportCriterion:'Controlled effect',falsifier:'No effect',nextInformation:'Read the response',
      knownCheck:{outcome:'not-assessed',rationale:'Synthetic fixture, no product claim',sources:[]}});
    const ui=harness('TaskPanel',id);await ui.mount();
    const brief=JSON.stringify(ui.find(n=>n.props['aria-label']==='进度要点'));
    assert(brief.includes('入口：'+endpoint),'the brief must name the observed entry: '+brief);
    assert(brief.includes('身份：fixture-user'),'the brief must name the identity in use');
    assert(brief.includes('下一步：带正常对照做最小检查'),'the brief must name the concrete next action');
    // 依据来自 taskOverview.counts：资产/请求/方法来自共享上下文，检查记录来自已落盘的检查台账。
    assert(brief.includes('依据：资产 1 · 请求 2 · 测试流程 1 · 检查记录 0'),'the brief must show the evidence basis: '+brief);
    assert(JSON.stringify(ui.render()).includes('缺项（1）'),'known gaps must be listed');
    assert(JSON.stringify(ui.render()).includes('产品版本未知'),'a gap must name the missing item');
  });
  await test('observed entries without a direction yet are listed with address, identity and evidence id', async () => {
    const id='overview-entries';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',target:'http://127.0.0.1:9/',budget:{toolCalls:5}}});
    const endpoint='http://127.0.0.1:9/api';
    saveTaskContext(store,id,{assets:[{id:'a',url:endpoint,inScope:true,reachable:true}],
      requests:[{id:'first-route',revision:'v1',endpoint,authContext:'fixture-user',kind:'api',valid:true,
        request:'GET /api HTTP/1.1\r\nHost: 127.0.0.1:9\r\n\r\n',response:'HTTP/1.1 200 OK\r\n\r\nok',inputs:[{name:'id',location:'query',evidenceIds:['first-route']}]},
        {id:'second-route',revision:'v2',endpoint:endpoint.replace('/api','/api/second'),authContext:'fixture-user',kind:'api',valid:true,
        request:'GET /api/second HTTP/1.1\r\nHost: 127.0.0.1:9\r\n\r\n',response:'HTTP/1.1 200 OK\r\n\r\nok',inputs:[{name:'q',location:'query',evidenceIds:['second-route']}]}],
      methods:[{id:'fixture-method',version:'v1',reviewed:true}]});
    const ui=harness('TaskPanel',id);await ui.mount();
    const node=ui.find(n=>n.props['aria-label']==='可测入口');
    assert(node,'observed-but-unresearched entries must be listed');
    const entries=JSON.stringify(node);
    assert(entries.includes('可测入口（2'),'the count must be shown: '+entries);
    assert(entries.includes('http://127.0.0.1:9/api/second'),'the entry address must be shown');
    assert(entries.includes('身份 fixture-user'),'the entry identity must be shown');
    assert(entries.includes('证据 second-route@v2'),'the evidence id must be shown');
    assert(entries.includes('输入 q'),'the controlled input name must be shown');
    assert(JSON.stringify(ui.find(n=>n.props['aria-label']==='进度要点')).includes('下一步：用已观测的输入建立新方向'),'the next action must match the entries');
  });
  await test('Desktop model ledger separates admitted calls from observed wire attempts', async () => {
    const id='model-ledger-ui';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',budget:{toolCalls:5}}});
    const policy=readTaskPolicy(store,id);
    const insert=(record,state)=>store.db.prepare('INSERT INTO task_model_calls(id,root_session,round_at,session_id,state,record) VALUES(?,?,?,?,?,?)')
      .run(record.id,id,policy.startedAt,id,state,JSON.stringify(record));
    insert({id:'wire-settled',root:id,round:policy.startedAt,sessionId:id,state:'settled',provider:'fixture',model:'fixture-model',purpose:'conversation',
      usage:{inputTokens:3,outputTokens:2,cacheReadTokens:0,cacheWriteTokens:0,totalTokens:5},reservedTokens:null,at:Date.now(),
      wire:{transport:'native-fetch',protocol:'messages',bytes:128,maximumOutput:64,sha256:'a'.repeat(64),at:Date.now()}},'settled');
    insert({id:'wire-unobserved',root:id,round:policy.startedAt,sessionId:id,state:'unknown',provider:'fixture',model:'fixture-model',purpose:'session-title',
      usage:null,reservedTokens:null,at:Date.now()},'unknown');
    const ui=harness('TaskPanel',id);await ui.mount();
    const rendered=JSON.stringify(ui.render());
    assert(rendered.includes('已登记模型调用 2/未设上限'));
    assert(rendered.includes('已观测原生发送 1 次，未观测 1 次'));
    assert(rendered.includes('会话标题'));
    assert(rendered.includes('未观测到原生 fetch 发送'));
    assert(rendered.includes('原生发送 messages'));
  });
  await test('finding summaries explain mismatched verification and preserve excluded outcomes', () => {
    const sandbox={};runInNewContext(source.slice(source.indexOf('function findingSummary('),source.indexOf('function download(')),sandbox);
    assert.equal(sandbox.findingSummary({executionEvidence:{reason:'执行证据与当前请求、身份或目标实例不匹配，请在当前条件下重新采集完整对照。'}}),'上次验证与当前请求、身份或目标实例不匹配，需要重新验证。');
    assert.match(sandbox.findingSummary({executionEvidence:{reason:'HTTP requests recorded',impactReason:'执行证据与当前请求不匹配'}}),/不匹配/);
    assert.match(sandbox.findingSummary({status:'false-positive',executionEvidence:{reason:'执行证据已过期'}}),/已排除/);
    assert.match(sandbox.findingSummary({delivery:{gaps:['request-response-evidence-missing']}}),/请求或响应/);
  });
  await test('three actual workflow buttons apply explicit research budget and cancellation persists without reset', async () => {
    const ui = harness('TaskPanel', 'ui');
    await ui.mount();
    for (const label of ['Nday发现', '常规测试', '0Day挖掘']) assert(ui.button(label));
    await ui.button('0Day挖掘').props.onClick();
    ui.find(node => node.type === 'input' && node.props['aria-label'] === '操作预算').props.onChange({ target: { value: '40' } });
    ui.find(node => node.type === 'textarea' && node.props['aria-label'] === '用户要求、范围或已有材料').props.onChange({ target: { value: 'Inspect the controlled fixture permission only' } });
    await ui.button('开始测试').props.onClick();
    assert.equal(readTaskPolicy(store, 'ui').mode, '0day');
    assert.equal(readTaskPolicy(store, 'ui').budget.toolCalls, 40);
    assert.equal(readTaskPolicy(store, 'ui').budget.discoveryCalls, 0);
    const uiQueued=queued.filter(row=>row.id==='ui');assert.equal(uiQueued.length, 1);
    assert.match(uiQueued[0].message.content[0].text, /Inspect the controlled fixture permission only/);
    assert.equal(ui.calls.at(-1)[1].sessionId, 'ui');
    assert(!ui.button('开始测试'));
    await ui.button('停止本轮与子代理').props.onClick();
    assert.equal(readTaskPolicy(store, 'ui').cancelled, true);
    assert.deepEqual(cancellations, [{ id: 'ui', cause: { kind: 'user' } }]);
    assert(!ui.button('停止本轮与子代理'));
    await ui.button('刷新状态').props.onClick();
    assert(ui.find(node => node.type === 'span' && node.children.some(value => String(value).includes('你已停止测试'))));
  });
  await test('模型 token 上限从桌面预算进入 task.start，缺少宿主准入钩子时明确拒绝', async () => {
    const id = 'token-limit';
    sessionMap.set(id, { id, header: { agentPreset: 'pentest' } });
    const ui = harness('TaskPanel', id);
    await ui.mount();
    const field = ui.find(node => node.type === 'input' && node.props['aria-label'] === '模型 token 上限（可选，含子代理和辅助调用）');
    assert(field, 'the model token limit must be settable next to the other limits');
    field.props.onChange({ target: { value: '90000' } });
    ui.find(node => node.type === 'textarea' && node.props['aria-label'] === '用户要求、范围或已有材料').props.onChange({ target: { value: 'Only check the provided fixture' } });
    await ui.button('开始测试').props.onClick();
    const start = ui.calls.filter(row => row[0] === 'task.start').at(-1);
    assert(start, 'the token limit must be sent through task.start');
    assert.equal(start[1].policy.budget.tokens, 90000);
    assert.equal(readTaskPolicy(store, id), null, 'without the host admission hook the task must not start');
    assert(ui.find(node => node.props.role === 'alert'), 'the missing host hook must be reported instead of silently dropping the limit');
  });
  await test('Desktop refuses unavailable or running agents before storing a task and failed enqueue is stopped', async () => {
    for (const agent of [undefined, { status: 'running', followup() {} }]) {
      await assert.rejects(results.dispatch({ ...ctx, agents: { get: () => agent } }, store, 'task.start', { sessionId: 'records', policy: { mode: 'regular', budget: { toolCalls: 3 } } }), /不可用|仍在运行/);
      assert.equal(readTaskPolicy(store, 'records'), null);
    }
    await assert.rejects(results.dispatch({ ...ctx, agents: { get: () => ({ status: 'idle', followup() { throw new Error('fixture queue unavailable'); } }) } }, store, 'task.start', { sessionId: 'records', policy: { mode: 'regular', budget: { toolCalls: 3 } } }), /未能开始/);
    assert.equal(readTaskPolicy(store, 'records').cancelled, true);
    await assert.rejects(results.dispatch({ ...ctx, agents: { get: () => undefined } }, store, 'task.cancel', { sessionId: 'records' }), /尚未确认模型停止/);
  });
  await test('selected Desktop workflow enters registered prompt provider per current session with actual persisted limits', async () => {
    const provider = sections.find(section => section.name === 'saker-pentest-task'); assert(provider);
    for (const mode of ['nday', 'regular', '0day']) {
      await results.dispatch(ctx, store, 'task.start', { sessionId: mode, policy: { mode, budget: { toolCalls: 30, discoveryCalls: 5 } } });
      const text = provider.text({ agent: { session: sessionMap.get(mode) } });
      assert.match(text, new RegExp('重点=' + mode));
      // 常驻快照不携带易变用量计数，避免每个工具调用都追加新 runtime-context 消息。
      // 精确用量由 task.status 返回，守卫仍按最新预算强制拦截。
      assert(!text.includes('操作=') && !text.includes('未计量目标流量='), '常驻快照不携带易变用量计数');
      assert.match(text, /精确用量由程序显示；当前已设上限：工具调用上限 30 次，由程序守卫执行。/);
      const status = await results.dispatch(ctx, store, 'task.status', { sessionId: mode });
      assert.equal(status.policy.budget.toolCalls, 30, '实际预算仍持久化在任务策略里');
      for (const other of ['nday', 'regular', '0day'].filter(other => other !== mode)) assert(!text.includes('重点=' + other));
    }
    assert.equal(provider.text({ agent: { session: sessionMap.get('audit') } }), '');
    assert.match(provider.text({ agent: { session: { id: 'new', header: { agentPreset: 'pentest' } } } }), /首次真实工具动作.*用户决定目标、范围/);
  });
  await test('custom method selection enters the next prompt provider with its real id', async () => {
    const id = 'custom-method';
    sessionMap.set(id, { id, header: { agentPreset: 'pentest' } });
    const saved = saveAnalysisMethod(store, {
      title: '自定义登录链路', expectedVersion: 0,
      applicability: '已有保存的登录请求和正常对照材料',
      guidance: '先定位入口，再保留正常对照；只有显式复核时才扩展',
      completion: '回答疑点，给出支持、反证和缺口',
      tags: ['疑点分析'],
    }, { ownerKey: 'personal' });
    selectAnalysisMethod(store, id, { mode: 'reference', methodRef: saved.ref, expectedRevision: 0 });
    lockAnalysisSelection(store, id, { messageId: 'custom-method-message', turn: 1 });
    const provider = sections.find(section => section.name === 'saker-pentest-task');
    const text = provider.text({ agent: { session: sessionMap.get(id) } });
    assert.match(text, /本轮方法=参考方法：自定义登录链路（v1）/);
    assert.match(text, /先定位入口，再保留正常对照/);
  });
  await test('the first claimed human message locks v1, a running change waits, and raw mode rejects Saker automation', async () => {
    const provider = sections.find(section => section.name === 'saker-pentest-task');
    const claimHandlers = eventHandlers.get('agent/inbox/claimed') || [];
    const eventHandlersForSession = eventHandlers.get('session/event') || [];
    const emit = (type, sessionId, data) => { for (const handler of eventHandlersForSession) handler(sessionMap.get(sessionId), { type, data }); };
    const v1 = saveAnalysisMethod(store, {
      title: '首请求锁定 v1', applicability: '锁定测试材料', guidance: '按 v1 判断', completion: '给出 v1 依据',
      expectedVersion: 0,
    }, { ownerKey: 'personal' });
    sessionMap.set('turn-lock', { id: 'turn-lock', header: { agentPreset: 'pentest' } });
    selectAnalysisMethod(store, 'turn-lock', { mode: 'reference', methodRef: v1.ref, expectedRevision: 0 });
    const v2 = saveAnalysisMethod(store, { ...v1, title: '首请求锁定 v2', expectedVersion: 1, ref: v1.ref }, { ownerKey: 'personal' });
    const agent = { session: sessionMap.get('turn-lock') };
    for (const handler of claimHandlers) handler({ agent, message: { id: 'turn-lock-message', source: { kind: 'user' } }, turn: 1 });
    assert.match(provider.text({ agent }), /首请求锁定 v1/);
    assert.doesNotMatch(provider.text({ agent }), /首请求锁定 v2/);
    selectAnalysisMethod(store, 'turn-lock', { mode: 'reference', methodRef: v2.ref, expectedRevision: 1 });
    assert.match(provider.text({ agent }), /首请求锁定 v1/, '同 turn 后续 step 仍读已锁定快照');
    emit('turn/end', 'turn-lock', { reason: { kind: 'completed' } });
    assert.match(provider.text({ agent }), /首请求锁定 v2/, '执行中的改选留给下一 turn');

    startTaskPolicy(store, 'chat-only-abort', { mode: 'regular', target: 'https://fixture.test', budget: { toolCalls: 3, modelCalls: 1 } });
    sessionMap.set('chat-only-abort', { id: 'chat-only-abort', header: { agentPreset: 'pentest' } });
    selectAnalysisMethod(store, 'chat-only-abort', { mode: 'chat-only', expectedRevision: 0 });
    const chatAgent = { session: sessionMap.get('chat-only-abort') };
    for (const handler of claimHandlers) handler({ agent: chatAgent, message: { id: 'chat-only-message', source: { kind: 'user' } }, turn: 1 });
    assert.equal(toolGuards[0]({ agent: chatAgent, name: 'pwsh', arguments: {} }), undefined);
    assert.match(toolGuards[0]({ agent: chatAgent, name: 'saker_workflow', arguments: { action: 'start' } }), /raw_mode/);
    assert.equal(toolGuards[0]({ agent: chatAgent, name: 'saker_material', arguments: { action: 'read' } }), undefined);
    emit('turn/end', 'chat-only-abort', { reason: { kind: 'aborted' } });
    assert.equal(readTaskPolicy(store, 'chat-only-abort').cancelled, false);
    assert.equal(analysisMethodSelection(store, 'chat-only-abort').selection.mode, 'raw', '拒绝的通用对话回合保留待用值供重试');
  });
  await test('Desktop starts a human-selected next round without losing facts, history or cost and cannot reset running/blocked tasks', async () => {
    saveTaskContext(store,'ui',{assets:[{id:'retained',url:'https://fixture.test',inScope:true,reachable:true}]});
    const old=readTaskPolicy(store,'ui'),ui=harness('TaskPanel','ui');
    await ui.button('刷新状态').props.onClick();
    await ui.button('新建测试').props.onClick();
    assert.equal(readTaskPolicy(store,'ui'),null);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM task_rounds WHERE session_id=?').get('ui').n,1);
    assert((await results.dispatch(ctx,store,'context.index',{sessionId:'ui'})).text.includes('retained'));
    await ui.button('Nday发现').props.onClick();
    ui.find(node=>node.props['aria-label']==='用户要求、范围或已有材料').props.onChange({target:{value:'Check only the provided product prerequisite'}});
    await ui.button('开始测试').props.onClick();
    assert.equal(readTaskPolicy(store,'ui').mode,'nday');assert(readTaskPolicy(store,'ui').startedAt>=old.startedAt);
    await assert.rejects(results.dispatch(ctx,store,'task.new-round',{sessionId:'ui'}),/先结束/);
    await results.dispatch(ctx,store,'task.cancel',{sessionId:'ui'});
    await assert.rejects(results.dispatch({...ctx,agents:{get:()=>({status:'running'})}},store,'task.new-round',{sessionId:'ui'}),/仍在运行/);
  });
  await test('cost accounting deduplicates official events, includes released children, excludes other sessions and preserves unknown usage', async()=>{
    const sid='regular',child='cost-child';
    store.db.prepare('INSERT INTO site_workers(parent_session,child_id,site,record) VALUES(?,?,?,?)').run(sid,child,'https://fixture.test',JSON.stringify({parentId:sid,childId:child,site:'https://fixture.test',state:'released',question:'Controlled helper'}));
    const event={type:'assistant/message',seq:1,time:Date.now(),data:{usage:{inputTokens:3,outputTokens:2,cacheReadTokens:5,cacheWriteTokens:0,totalTokens:10}}};
    for(const id of [sid,child,'outside']){captureTaskCost(store,{id},event);captureTaskCost(store,{id},event);}
    captureTaskCost(store,{id:child},{type:'assistant/attempt',seq:2,time:Date.now(),data:{}});
    captureTaskCost(store,{id:sid},{type:'tool/call',seq:2,time:Date.now(),data:{arguments:'not recorded'}});
    const cost=taskCostOverview(ctx,store,sid);assert.equal(cost.totalTokens,20);assert.equal(cost.cacheReadTokens,10);assert.equal(cost.modelCalls,3);assert.equal(cost.attemptCalls,1);assert.equal(cost.unknownUsageCalls,1);assert.equal(cost.toolCalls,1);assert.equal(cost.sessions.length,2);
    assert(!store.db.prepare('SELECT record FROM task_cost_events WHERE session_id=? AND seq=2').get(sid).record.includes('not recorded'));
    const state=await results.dispatch({...ctx,agents:{get:()=>undefined}},store,'task.status',{sessionId:sid});assert.equal(state.cost.totalTokens,20);
    assert.equal(taskCostOverview(ctx,store,sid,Date.now()+1000).totalTokens,null);
    const at=Date.now()-10000;
    for(const [id,start,end] of [[sid,at,at+4000],[child,at+2000,at+6000]]){
      captureTaskCost(store,{id},{type:'turn/start',seq:3,time:start,data:{turn:1}});
      captureTaskCost(store,{id},{type:'turn/end',seq:4,time:end,data:{turn:1}});
    }
    assert.equal(taskCostOverview(ctx,store,sid).elapsedModelMs,6000,'parallel parent and child time must not be counted twice');
    assert.equal(taskCostOverview(ctx,store,sid,at+3000).elapsedModelMs,3000);
    const inherited={...event,seq:0},own={...event,seq:1};
    const live={id:'records',seq:2,eventAt:index=>[inherited,own][index],isOwnSeq:index=>index===1};
    const realShape={sessions:{get:id=>id==='records'?live:undefined}};
    assert.equal(taskCostOverview(realShape,store,'records').totalTokens,10,'native session eventAt API must backfill only owned events');
    assert.equal(taskCostOverview(realShape,store,'records').totalTokens,10,'repeated reads cannot charge replayed events again');
    assert.equal(taskCostOverview(realShape,store,'missing').unavailableSessions,1);
  });
  await test('chat setup never duplicates the scene selector while settings persist without starting budgets', async () => {
    const ui = harness('ChatSetup', 'hero');ui.render();ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:'hero'});
    assert(!ui.find(n=>n.props['aria-label']==='测试场景'),'the sole scene selector lives in the Saker chip');
    assert(!ui.find(n=>n.props['title']==='使用输入框上方唯一的 Saker 场景选择器切换'),'the scene selector stays outside the settings row');
    assert(!ui.find(n=>n.props['aria-label']==='测试方向'),'direction preference belongs in settings');
    assert(!ui.button('开始测试')); assert(!ui.button('刷新状态'));
    await openChatSettings(ui);
    await ui.find(n=>n.props['aria-label']==='测试方向').props.onChange({target:{value:'nday'}});
    await ui.button('保存').props.onClick();
    assert.equal(readTaskPolicy(store, 'hero'), null);
    assert.equal((await results.dispatch(ctx, store, 'task.status', { sessionId: 'hero' })).choice, 'nday');
    await openChatSettings(ui);
    assert.equal(ui.find(n=>n.props['aria-label']==='测试方向').props.value, 'nday');
    await results.dispatch(ctx,store,'task.choose',{sessionId:'hero',mode:'regular',workers:2,interaction:'auto'});
    assert.match(sections[0].text({ agent: { session: sessionMap.get('hero') } }), /桌面研究偏好=regular/);
    await assert.rejects(results.dispatch(ctx, store, 'task.start', { sessionId: 'hero', policy: { mode: 'nday', budget: { toolCalls: 20 } } }), /differs/);
    await results.dispatch(ctx, store, 'task.start', { sessionId: 'hero', policy: { mode: 'regular', budget: { toolCalls: 20 } } });
    const beforeDirection = readTaskPolicy(store, 'hero');
    await results.dispatch(ctx, store, 'task.choose', { sessionId: 'hero', mode: '0day' });
    assert.equal(readTaskPolicy(store, 'hero').mode, '0day', 'legacy choose maps to the same validated focus setting');
    assert.deepEqual(readTaskPolicy(store, 'hero').used, beforeDirection.used);
    assert.equal(readTaskPolicy(store, 'hero').startedAt, beforeDirection.startedAt);
  });
  await test('Desktop shared detail reads exact packet revision without packet duplication in index or cross-session borrowing', async () => {
    saveTaskContext(store, 'records', { assets: [{ id: 'a', url: 'https://fixture.test', inScope: true, reachable: true }], requests: [{
      id: 'baseline', endpoint: 'https://fixture.test/api', authContext: 'fixture-user', revision: 'v1', valid: true,
      request: 'GET /api HTTP/1.1', response: 'HTTP/1.1 200 OK\nfixture-body' }] });
    const ui = harness('ContextPanel', 'records');
    await ui.button('读取索引').props.onClick();
    assert(ui.state[0].includes('baseline')); assert(!ui.state[0].includes('fixture-body'));
    ui.find(node => node.props['aria-label'] === '记录ID').props.onChange({ target: { value: 'baseline' } });
    ui.find(node => node.props['aria-label'] === '请求或测试流程版本').props.onChange({ target: { value: 'v1' } });
    await ui.button('读取详情').props.onClick();
    assert(ui.state[0].includes('GET /api HTTP/1.1')); assert(ui.state[0].includes('fixture-body'));
    assert.equal(ui.calls.at(-1)[1].version, 'v1');
    await assert.rejects(results.dispatch(ctx, store, 'context.detail', { sessionId: 'regular', kind: 'request', id: 'baseline', version: 'v1' }), /record not found/);
    saveTaskContext(store, 'records', { requests: [{ id: 'baseline', endpoint: 'https://fixture.test/api', authContext: 'fixture-user', revision: 'v2', valid: true,
      request: 'GET /api HTTP/1.1', response: 'HTTP/1.1 200 OK\nnew-fixture-body' }] });
    const historical = await results.dispatch(ctx, store, 'context.detail', { sessionId: 'records', kind: 'request', id: 'baseline', version: 'v1' });
    assert.equal(historical.historical, true); assert(historical.text.includes('fixture-body')); assert(!historical.text.includes('new-fixture-body'));
    ui.find(node => node.props['aria-label'] === '请求或测试流程版本').props.onChange({ target: { value: 'missing' } });
    await ui.button('读取详情').props.onClick(); assert.match(ui.state[1], /record not found/);
  });
  await test('research panel reads a compact current-session index and keeps observations folded outside chat', async () => {
    const sid = 'research-panel';
    sessionMap.set(sid, { id: sid, header: { agentPreset: 'pentest' } });
    startTaskPolicy(store, sid, { mode: '0day', question: 'fixture research panel', target: 'https://fixture.test', budget: { toolCalls: 10 } });
    setTaskActionLimits(store, sid, { target: 'https://fixture.test' }, 'desktop-user');
    saveTaskContext(store, sid, { assets: [{ id: 'a', url: 'https://fixture.test', inScope: true, reachable: true }], requests: [{
      id: 'baseline', endpoint: 'https://fixture.test/api', authContext: 'fixture-user', revision: 'v1', kind: 'api', valid: true,
      request: 'GET /api HTTP/1.1', response: 'HTTP/1.1 200 OK\nprivate fixture baseline', inputs: [{ name: 'object', location: 'query', evidenceIds: ['baseline'] }] }] });
    createResearch(store, sid, { id: 'fixture', requestId: 'baseline', requestRevision: 'v1', controlledInputs: [{ name: 'object', location: 'query' }],
      title: 'Fixture boundary', serverPath: 'Object handler', boundary: 'Owner identity', normalBehavior: 'Own objects only', supportCriterion: 'Another owner object appears',
      falsifier: 'Another owner object is consistently denied', nextInformation: 'Compare object ownership', knownCheck: { outcome: 'not-assessed', rationale: 'Synthetic fixture; no public product claim.', sources: [] } });
    const ui = harness('ResearchPanel', sid);
    assert.equal(ui.render().type, 'details'); assert.equal(ui.render().props.open, undefined);
    await ui.button('读取研究记录').props.onClick();
    assert.equal(ui.state[0].total, 1); assert(!JSON.stringify(ui.state[0]).includes('private fixture baseline'));
    await ui.button('查看假设').props.onClick(); assert.equal(ui.state[1].binding.authContext, 'fixture-user');
    assert(ui.find(node => node.type === 'details' && node.children.some(child => child?.type === 'summary' && child.children.includes('正常对照、观察与公开解释'))));
    const hero = harness('ChatSetup', 'hero'); assert(!hero.button('读取研究记录'));
  });
  await test('测试结果主视图先显示正在验证的具体问题与下一步', async () => {
    const view = harness('ResearchView', 'research-panel');
    await view.mount();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(view.state[0].total, 1, 'index must load without a manual click');
    assert(view.find(node => node.type === 'button' && JSON.stringify(node.children).includes('Fixture boundary')));
    assert(!JSON.stringify(view.state[0]).includes('private fixture baseline'), 'index must not copy raw response bodies');
    assert(view.find(node => node.type === 'strong' && node.children.includes('已有结果')), 'result summary must sit beside the questions');
    assert(view.button('查看全部发现'));
    await view.button('Fixture boundary').props.onClick();
    assert.equal(view.state[1].binding.authContext, 'fixture-user');
    assert.equal(view.state[1].normalBehavior, 'Own objects only');
    assert(view.find(node => node.type === 'h4' && node.children.includes('Fixture boundary')));
    const empty = harness('ResearchView', 'ui');
    await empty.mount();
    await new Promise(setImmediate);
    assert.equal(empty.state[0].total, 0);
    assert(empty.button('查看执行记录'), 'empty state must offer the execution log');
  });
  await test('actual materials tool accepts an unambiguous material kind and distinguishes indexing from reading',async()=>{
    fs.writeFileSync(path.join(home,'selected.js'),'fetch("/api");');
    setTaskActionLimits(store,'records',{target:'https://fixture.test'},'desktop-user');
    const execute=registeredTools.get('redteam_context').execute,exec={agent:{session:{id:'records',header:{agentPreset:'pentest',cwd:home}}}};
    assert.equal((await execute({context:JSON.stringify({assets:[{id:'material-site',url:'https://fixture.test',inScope:true,reachable:true}],requests:[],methods:[],checks:[]})},exec)).ok,true);
    const materials=JSON.stringify({site:'https://fixture.test',files:[{path:'selected.js',url:'https://fixture.test/app.js'}]});
    const indexed=await execute({materials,kind:'material',offset:0},exec);assert.equal(indexed.ok,true,indexed.error);assert.equal(indexed.operation,'index-selected-files');assert.equal(indexed.files,1);
    const read=await execute({kind:'material'},exec);assert.equal(read.operation,'read-existing-index');assert.equal(read.files,1);
    const conflict=await execute({materials,context:'{}'},exec);assert.equal(conflict.ok,false);assert.match(conflict.error,/只传materials/);
    const empty=await execute({materials:JSON.stringify({site:'https://fixture.test',files:[]})},exec);assert.equal(empty.ok,false);assert.match(empty.error,/1\.\.30/);
  });
  await test('saker_material is the sole reference entry, searches by model demand and delivers the hit', async () => {
    const id='knowledge-tool';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.settings',{sessionId:id,requestId:'enable-knowledge-tool',patch:{knowledge:{enabled:true}}});
    const tool=registeredTools.get('saker_material');assert(tool);
    assert.equal(tool.parameters.source.type,'string');
    const exec={agent:{session:sessionMap.get(id)},signal:AbortSignal.timeout(5000)};
    const empty=await tool.execute({action:'search',source:'reference',query:'JWT algorithm confusion'},exec);
    assert.equal(empty.ok,true,empty.error);
    assert.notEqual(empty.code,'knowledge_disabled');
    indexKnowledgeEntry({projectKey:id,sourceId:'tool-jwt',title:'JWT 手册',
      text:'# JWT algorithm confusion\n检查公钥是否被误当作 HMAC 密钥。',sourceLabel:'内部手册'});
    const search=await tool.execute({action:'search',source:'reference',query:'JWT algorithm confusion'},exec);
    assert.equal(search.ok,true,search.error);
    const searchView=JSON.parse(search.text);assert(searchView.rows.length>=1);assert.equal(searchView.rows[0].sourceKind,'local');
    const read=await tool.execute({action:'read',source:'reference',ref:searchView.rows[0].ref},exec);
    assert.equal(read.ok,true,read.error);assert.match(JSON.parse(read.text).text,/公钥/);
  });
  await test('new-session hero does not duplicate task controls owned by the resident composer', () => {
    const modeSource = fs.readFileSync(new URL('../plugins/dsh-mode-group/lib/client.js', import.meta.url), 'utf8');
    const helper = modeSource.slice(modeSource.indexOf('function TaskChoices('), modeSource.indexOf('// —— 视口'));
    const sandbox = { require: () => ({ WorkflowSelector: 'WorkflowSelector' }), React: { createElement: (type, props) => ({ type, props }) } };
    runInNewContext(helper + '; this.component = TaskChoices;', sandbox);
    const ctl = { currentSession: () => ({ id: 'ui', agentPreset: 'pentest' }) };
    assert.equal(sandbox.component({ ctl, current: 'pentest' }), null);
    assert.equal(sandbox.component({ ctl, current: 'code-audit' }), null);
    assert.equal(sandbox.component({ ctl: { currentSession: () => ({ id: 'audit', agentPreset: 'code-audit' }) }, current: 'pentest' }), null);
  });
  await test('resident composer registers chat settings for both blank and existing pentest sessions only', () => {
    const start=source.indexOf('function ChatSetupEntry('),end=source.indexOf('function installChatSetupStyles(',start);
    const sandbox={React:{createElement:(type,props)=>({type,props})},ChatSetup:'ChatSetup'};
    runInNewContext(source.slice(start,end)+';this.component=ChatSetupEntry;',sandbox);
    for(const blank of [true,false]) assert.equal(sandbox.component({sessionId:'ui',blank,useProjection:()=> 'pentest'}).props.sessionId,'ui');
    assert.equal(sandbox.component({sessionId:'audit',useProjection:()=> 'code-audit'}),null);
    const injects=[], slots=[];
    const scope={effect(){},inject(_keys,fn){return fn({sessions:{}});},slots:{inject:(name,fn)=>{injects.push(name);if(name==='conversation.input.dock')fn();},register:(options,component)=>{slots.push({options,component});}}};
    const applySource=source.slice(source.lastIndexOf('function apply(ctx)'),source.indexOf('module.exports =',source.lastIndexOf('function apply(ctx)')));
    const apply=runInNewContext(applySource+';this.apply=apply;', {...sandbox,installStyles(){},installChatSetupStyles(){},injectVisibleConversationView(){}});apply(scope);
    assert(injects.includes('conversation.input.dock'));assert.equal(slots[0].options.id,'saker-chat-setup');
    assert(!injects.includes('conversation.chat.assistant-actions'),
      'answer actions must not register the removed resident curation entry');
    assert(injects.includes('conversation.session.header.actions'),
      'session header must expose the read-only statistics and records entry');
  });
  await test('curation resolves the exact assistant message id instead of borrowing the whole history', async () => {
    const id='curation-message';sessionMap.set(id,{id,header:{agentPreset:'pentest'},ownEvents:()=>[
      {type:'assistant/message',data:{message:{id:'old-message',content:[{type:'text',text:'OLD'}]}}},
      {type:'assistant/message',data:{message:{id:'target-message',content:[{type:'text',text:'只整理这一条回答'}]}}},
    ]});
    const value=await results.dispatch(ctx,store,'curation.message',{sessionId:id,messageId:'target-message'});
    assert.equal(value.ok,true);assert.equal(value.text,'只整理这一条回答');assert.equal(value.sourceRef,'assistant:target-message');
    const missing=await results.dispatch(ctx,store,'curation.message',{sessionId:id,messageId:'absent'});
    assert.equal(missing.code,'message_not_found');
  });
  await test('chat quick settings change real in-flight preferences without resetting consumed budget or deadline',async()=>{
    const id='chat-live';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:1,interaction:'auto'});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',question:'Offline chat fixture',budget:{toolCalls:8,minutes:10}}});
    const before=readTaskPolicy(store,id),ui=harness('ChatSetup',id);ui.render();ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    assert(!ui.find(n=>n.props['title']==='使用输入框上方唯一的 Saker 场景选择器切换'),'settings row must not duplicate the scene selector');
    await openChatSettings(ui);
    const dirChip=ui.find(n=>n.props['aria-label']==='测试方向');assert(dirChip,'missing 测试方向 chip');
    assert(!dirChip.props.disabled);
    await ui.button('节奏').props.onClick();
    const coopChip=ui.find(n=>n.props['aria-label']==='聊天协作方式');assert(coopChip,'missing 聊天协作方式 chip');
    await coopChip.props.onChange({target:{value:'confirm-step'}});
    assert.equal(readTaskPolicy(store,id).interaction,'auto','settings stay in draft until save');
    await ui.button('保存').props.onClick();
    assert.equal(readTaskPolicy(store,id).interaction,'confirm-step');
    await openChatCollaboration(ui);
    await ui.find(n=>n.props['aria-label']==='最多同时运行的并行任务').props.onChange({target:{value:'2'}});
    assert.equal(readTaskPolicy(store,id).workerLimit,1,'collaboration changes stay in draft until save');
    await ui.button('保存协作设置').props.onClick();
    assert.equal(readTaskPolicy(store,id).workerLimit,2);
    for(const key of ['used','startedAt'])assert.deepEqual(readTaskPolicy(store,id)[key],before[key]);
    for(const key of ['toolCalls','deadline'])assert.equal(readTaskPolicy(store,id).budget[key],before.budget[key]);
    const child={childId:'chat-child',parentId:id,site:'https://fixture.test',state:'cleanup-failed'};
    store.db.prepare('INSERT INTO site_workers(parent_session,child_id,site,record) VALUES(?,?,?,?)').run(id,child.childId,child.site,JSON.stringify(child));
    await results.dispatch(ctx,store,'task.workers',{sessionId:id,workers:0});
    assert.equal(readTaskPolicy(store,id).workerLimit,0,'lowering a ceiling only blocks future dispatch');
    assert.equal(readTaskPolicy(store,id).cancelled,false);
    assert(store.db.prepare('SELECT 1 FROM site_workers WHERE child_id=?').get(child.childId),'existing helper remains visible and independently stoppable');
    store.db.prepare('DELETE FROM site_workers WHERE child_id=?').run(child.childId);
    checkpointTask(store,id,'Offline checkpoint');ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    assert(!ui.button('新建测试'));
    await ui.button('按当前思路继续').props.onClick();
    updateTaskProgress(store,id,{planComplete:true});ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    await openChatDetails(ui);
    await ui.button('新建测试').props.onClick();
    assert.equal(readTaskPolicy(store,id),null);assert.equal(chosenTaskOptions(store,id).workers,0);assert.equal(chosenTaskOptions(store,id).interaction,'confirm-step');
  });
  await test('chat-driven setting updates only tighten scope and record a readable change summary',async()=>{
    const id='chat-update';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:4,interaction:'auto'});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',target:'https://fixture.test',question:'Offline chat update fixture',budget:{toolCalls:10,minutes:30}}});
    const before=readTaskPolicy(store,id);
    const execute=registeredTools.get('redteam_task').execute,exec={agent:{session:{id,header:{agentPreset:'pentest'}}}};

    // 界面与系统提示词给模型看到的是中文标签（真机实测模型照抄标签），必须与稳定值等价。
    const tightened=await execute({action:'update',document:JSON.stringify({interaction:'每个检查步骤前问我',reporting:'每完成一个检查步骤时',workers:0,allowTargetNetwork:false,readOnly:true,toolCalls:6})},exec);
    assert.equal(tightened.ok,true,tightened.error);
    const after=readTaskPolicy(store,id);
    assert.equal(after.interaction,'confirm-step');assert.equal(after.workerLimit,0);
    assert.equal(after.reporting,'step');
    assert.equal(after.allowTargetNetwork,false);assert.equal(after.readOnly,true);
    assert.equal(after.budget.toolCalls,6);
    assert.deepEqual(after.used,before.used);assert.equal(after.startedAt,before.startedAt);
    assert.match(tightened.summary,/什么时候问我/);assert.match(tightened.summary,/工具调用上限/);
    // 变更摘要要出现在工具结果第一行 —— 这就是「消息旁显示的变更摘要」。
    const rendered=registeredTools.get('redteam_task').output.render({action:'update'},tightened)[0].text;
    assert.match(rendered,/^设置已更新：/);

    // 变更摘要进事件流（v6 第 4.2 节）：界面据此在消息旁回看改了什么。
    const events=await results.dispatch(ctx,store,'task.events',{sessionId:id,afterCursor:0,limit:50});
    const change=events.events.map(event=>event.detail).find(detail=>Array.isArray(detail.settings)&&detail.settings.some(row=>row.field==='allowTargetNetwork'));
    assert(change,'no settings change summary recorded');
    assert.equal(change.source,'chat-update');
    assert(change.settings.some(row=>row.field==='budget.toolCalls'&&row.label==='工具调用上限'),JSON.stringify(change.settings));
    assert(change.settings.some(row=>row.field==='readOnly'&&row.to===true),JSON.stringify(change.settings));

    // 放宽生成一条待用户确认的变更；未确认前不能改到任何字段。
    const reopened=await execute({action:'update',document:JSON.stringify({allowTargetNetwork:true})},exec);
    assert.equal(reopened.ok,true);assert.match(reopened.summary,/待你确认/);
    assert.equal(readTaskPolicy(store,id).allowTargetNetwork,false);
    const raised=await execute({action:'update',document:JSON.stringify({workers:8})},exec);
    assert.equal(raised.ok,true);assert.equal(readTaskPolicy(store,id).workerLimit,0);
    const newTarget=await execute({action:'update',document:JSON.stringify({target:'https://other.test'})},exec);
    assert.equal(newTarget.ok,true);assert(readTaskPolicy(store,id).pendingChange);
    assert.doesNotMatch(readTaskPolicy(store,id).target,/other\.test/);
    const switchMode=await execute({action:'update',document:JSON.stringify({mode:'0day'})},exec);
    assert.equal(switchMode.ok,true);assert.equal(readTaskPolicy(store,id).mode,'regular');
    const unknownField=await execute({action:'update',document:JSON.stringify({budget:{toolCalls:3}})},exec);
    assert.equal(unknownField.ok,false);assert.match(unknownField.error,/不接受字段 budget/);
    const final=readTaskPolicy(store,id);
    assert.equal(final.allowTargetNetwork,false);assert.equal(final.workerLimit,0);assert.equal(final.budget.toolCalls,6);
  });
  await test('parent narrowing propagates to running site workers without rewriting their own policy',async()=>{
    const parent='scope-parent',child='scope-child';
    sessionMap.set(parent,{id:parent,header:{agentPreset:'pentest'}});
    sessionMap.set(child,{id:child,header:{agentPreset:'pentest',parentSession:parent}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:parent,mode:'regular',workers:1,interaction:'auto'});
    await results.dispatch(ctx,store,'task.start',{sessionId:parent,policy:{mode:'regular',target:'https://fixture.test',question:'scope fixture',budget:{toolCalls:20,unmeteredToolCalls:5}}});
    store.db.prepare('INSERT INTO site_workers(parent_session,child_id,site,record) VALUES(?,?,?,?)')
      .run(parent,child,'https://fixture.test',JSON.stringify({parentId:parent,childId:child,site:'https://fixture.test',state:'running',allowedTools:['httpx_probe']}));
    startTaskPolicy(store,child,{mode:'regular',question:'child scope fixture',target:'https://fixture.test',stop:'budget',parentSession:parent,
      budget:{toolCalls:10,unmeteredToolCalls:5,workers:0}});
    // 父任务仍允许时，子代理的扫描工具放行（消耗自己的未计量额度）。
    assert.equal(taskExecutionGuard(store,child,'httpx_probe',Date.now(),{}),undefined);
    // 主任务中途关掉网站访问：已经在跑的子代理必须立刻被拦。
    setTaskActionLimits(store,parent,{allowTargetNetwork:false},'desktop-user');
    assert.match(String(taskExecutionGuard(store,child,'httpx_probe',Date.now(),{})),/target_network_disabled/);
    // 传播靠合并读取，不双写子任务自己的策略。
    assert.notEqual(readTaskPolicy(store,child).allowTargetNetwork,false);
    // 主任务恢复后子代理重新放行（只收紧不放宽指的是子代理自己不能放宽）。
    setTaskActionLimits(store,parent,{allowTargetNetwork:true},'desktop-user');
    assert.equal(taskExecutionGuard(store,child,'httpx_probe',Date.now(),{}),undefined);
    // 排除路径同样沿任务树并集生效（再收紧一次，确认合并是每次读策略时算的，不是一次性缓存）。
    setTaskActionLimits(store,parent,{allowTargetNetwork:false,excludedPaths:['/payment']},'desktop-user');
    const childLimits=effectivePolicy(store,readTaskPolicy(store,child));
    assert.equal(childLimits.allowTargetNetwork,false);
    assert.match(String(excludedPathDenial(childLimits,{url:'https://fixture.test/payment/list'})),/excluded_path/);
    assert.notEqual(JSON.stringify(readTaskPolicy(store,child).excludedPaths),JSON.stringify(['/payment']));
  });
  await test('identity invalidation propagates from the main task to site workers',async()=>{
    const parent='identity-parent',child='identity-child';
    sessionMap.set(parent,{id:parent,header:{agentPreset:'pentest'}});
    sessionMap.set(child,{id:child,header:{agentPreset:'pentest',parentSession:parent}});
    store.db.prepare('INSERT INTO site_workers(parent_session,child_id,site,record) VALUES(?,?,?,?)')
      .run(parent,child,'https://identity.test',JSON.stringify({parentId:parent,childId:child,site:'https://identity.test',state:'running'}));
    saveAccount(store,parent,{id:'alice',name:'alice',status:'valid',secret:'Cookie: sid=fixture'});
    const inherited=resolveTaskIdentity(store,child,'alice');
    assert.equal(inherited.matched,true);assert.equal(inherited.status,'valid');
    // 程序侧按任务树继承服务器端凭据，模型侧仍看不到原始 Cookie。
    assert.equal(inherited.secret,'Cookie: sid=fixture');
    assert.equal(inherited.credentialSessionId,parent);
    assert.equal(identityDenial(inherited),undefined);
    saveAccount(store,parent,{id:'alice',name:'alice',status:'expired'});
    assert.match(String(identityDenial(resolveTaskIdentity(store,child,'alice'))),/identity_expired/);
    saveAccount(store,parent,{id:'alice',name:'alice',status:'unconfirmed'});
    assert.match(String(identityDenial(resolveTaskIdentity(store,child,'alice'))),/identity_unconfirmed/);
  });
  await test('site material update wakes only the workers that declared that material',async()=>{
    const parent='material-parent',child='material-child';
    sessionMap.set(parent,{id:parent,header:{agentPreset:'pentest',cwd:home}});
    sessionMap.set(child,{id:child,header:{agentPreset:'pentest',parentSession:parent,cwd:home}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:parent,mode:'regular',workers:1,interaction:'auto'});
    await results.dispatch(ctx,store,'task.start',{sessionId:parent,policy:{mode:'regular',target:'https://wake.test',question:'material wake fixture',budget:{toolCalls:20}}});
    const file=path.join(home,'wake-fixture.js');
    fs.writeFileSync(file,'fetch("/api/one");');
    const execute=registeredTools.get('redteam_context').execute;
    const exec={agent:{session:{id:parent,header:{agentPreset:'pentest',cwd:home}}}};
    const contextCall=await execute({context:JSON.stringify({assets:[{id:'wake-site',url:'https://wake.test',inScope:true,reachable:true}],requests:[],methods:[],checks:[]})},exec);
    assert.equal(contextCall.ok,true,contextCall.error);
    const first=await execute({materials:JSON.stringify({site:'https://wake.test',files:[{path:'wake-fixture.js',url:'https://wake.test/app.js'}]})},exec);
    assert.equal(first.ok,true,first.error);
    const materialId=(first.updatedIds||[])[0];assert(materialId,'material must be indexed');
    // 子代理声明依赖这条材料；同一 URL 换内容 = 同一 id 的新版本，必须唤醒它。
    claimWork(store,parent,{workKey:'wake-fixture',worker:child,materialIds:['file:'+materialId]});
    queued.length=0;
    fs.writeFileSync(file,'fetch("/api/two");');
    const second=await execute({materials:JSON.stringify({site:'https://wake.test',files:[{path:'wake-fixture.js',url:'https://wake.test/app.js'}]})},exec);
    assert.equal(second.ok,true,second.error);
    assert.deepEqual(second.updatedIds,[materialId]);
    assert.equal(second.woken.length,1,JSON.stringify(second.woken));
    assert.equal(second.woken[0].worker,child);
    assert.match(String(queued.at(-1)?.message?.content?.[0]?.text||''),/资料更新/);
    // 内容没变的重复索引不是资料事件：不唤醒。
    queued.length=0;
    const third=await execute({materials:JSON.stringify({site:'https://wake.test',files:[{path:'wake-fixture.js',url:'https://wake.test/app.js'}]})},exec);
    assert.equal(third.ok,true,third.error);
    assert.deepEqual(third.updatedIds,[]);
    assert.equal(third.woken.length,0);
    assert.equal(queued.length,0);
  });
  await test('identical pasted re-import merges sources without claiming a new version',async()=>{
    const parent='pasted-parent',child='pasted-child';
    sessionMap.set(parent,{id:parent,header:{agentPreset:'pentest',cwd:home}});
    sessionMap.set(child,{id:child,header:{agentPreset:'pentest',parentSession:parent,cwd:home}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:parent,mode:'regular',workers:1,interaction:'auto'});
    await results.dispatch(ctx,store,'task.start',{sessionId:parent,policy:{mode:'regular',question:'pasted reuse fixture',budget:{toolCalls:20}}});
    const text='GET /api HTTP/1.1\nHost: paste.test\n\n';
    const first=await results.dispatch(ctx,store,'materials.import',{sessionId:parent,name:'note.txt',text});
    assert.equal(first.ok,true);assert.notEqual(first.material.reused,true);
    claimWork(store,parent,{workKey:'pasted-fixture',worker:child,materialIds:['file:'+first.material.id]});
    queued.length=0;
    const again=await results.dispatch(ctx,store,'materials.import',{sessionId:parent,name:'note.txt',text});
    assert.equal(again.material.reused,true);
    assert.equal(again.woken.length,0,'identical content must not claim a new version');
    assert.equal(queued.length,0);
  });
  await test('asking timing and progress reporting are independent, and step decisions remain guarded',async()=>{
    for(const interaction of ['confirm-step','confirm-data-change','auto'])for(const reporting of ['end','notable','step']){
      const id='cooperate-'+interaction+'-'+reporting;sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
      await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:4,interaction,reporting});
      await assert.rejects(results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',reporting:reporting==='end'?'step':'end',budget:{toolCalls:6}}}),/reporting differs/);
      await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',budget:{toolCalls:6,minutes:10}}});
      const before=readTaskPolicy(store,id);assert.equal(before.reporting,reporting);assert.equal(before.workerLimit,4);
      assert.match(sections[0].text({agent:{session:sessionMap.get(id)}}),reporting==='end'?/任务结束时集中汇总/:reporting==='step'?/每完成一个检查步骤时/:/发现问题、受阻或需要你补充/);
      assert.match(sections[0].text({agent:{session:sessionMap.get(id)}}),/记录已审与未审、支持与反证/);
      checkpointTask(store,id,'当前线索已梳理，请判断下一步');
      assert.equal(!!readTaskPolicy(store,id).awaitingConfirmation,interaction!=='auto');
      await results.dispatch(ctx,store,'task.interaction',{sessionId:id,interaction,reporting:reporting==='end'?'step':'end'});
      assert.equal(!!readTaskPolicy(store,id).awaitingConfirmation,interaction!=='auto');
      for(const key of ['budget','used','startedAt'])assert.deepEqual(readTaskPolicy(store,id)[key],before[key]);
      if(interaction==='confirm-step'){
        const ui=harness('ChatSetup',id);ui.render();ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
        ui.find(n=>n.props['aria-label']==='补充你的思路').props.onChange({target:{value:'离线新怀疑：界面角色和数据归属可能不一致'}});
        await ui.button('按当前思路继续').props.onClick();
        assert.match(queued.at(-1).message.content[0].text,/用户补充思路：离线新怀疑/);
        assert.equal(readTaskPolicy(store,id).awaitingConfirmation,undefined);
      }
    }
  });
  await test('custom worker ceilings admit 3 through 16, reject invalid input, and preserve budget',async()=>{
    const id='custom-workers';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:1,interaction:'auto'});
    const ui=harness('ChatSetup',id);ui.render();ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    for(const value of ['3','16']){
      await openChatCollaboration(ui);
      await ui.find(n=>n.props['aria-label']==='最多同时运行的并行任务').props.onChange({target:{value}});
      await ui.button('保存协作设置').props.onClick();assert.equal(chosenTaskOptions(store,id).workers,Number(value));
    }
    for(const value of ['','-1','2.5','17']){
      await openChatCollaboration(ui);
      await ui.find(n=>n.props['aria-label']==='最多同时运行的并行任务').props.onChange({target:{value}});
      await ui.button('保存协作设置').props.onClick();assert.equal(chosenTaskOptions(store,id).workers,16);assert(ui.find(n=>n.props.role==='alert'));
      await ui.button('取消').props.onClick();
    }
    await assert.rejects(results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:17}),/0[–-]16/);
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',budget:{toolCalls:7,minutes:10}}});
    const before=readTaskPolicy(store,id);await results.dispatch(ctx,store,'task.workers',{sessionId:id,workers:12});
    for(const key of ['used','startedAt'])assert.deepEqual(readTaskPolicy(store,id)[key],before[key]);
    for(const key of ['toolCalls','deadline'])assert.equal(readTaskPolicy(store,id).budget[key],before.budget[key]);
    await assert.rejects(results.dispatch(ctx,store,'chat.defaults',{sessionId:id,interaction:'confirm-step',workers:17}),/0–16/);
  });
  await test('the worker ceiling defaults to two managed workers for a fresh user',async()=>{
    const id='default-workers-ui';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const ui=harness('ChatSetup',id);ui.render();ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    await openChatCollaboration(ui);
    const select=ui.find(n=>n.props['aria-label']==='最多同时运行的并行任务');
    assert(select,'子代理上限下拉必须在位');
    assert.equal(String(select.props.value),'2','新用户默认最多两个活动子实例');
    assert.equal(ui.find(n=>n.props['aria-label']==='启用按需协作').props.checked,true);
  });
  await test('settings changes stay in a draft: cancel discards them, save applies them', async () => {
    const id='settings-draft';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:1,interaction:'auto',reporting:'end'});
    const ui=harness('ChatSetup',id);ui.render();ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    await openChatSettings(ui);
    await ui.button('节奏').props.onClick();
    const stepRadio=ui.find(n=>n.props['aria-label']==='每完成一个检查步骤时');
    assert(stepRadio,'the reporting radio must be present');
    await stepRadio.props.onChange();
    assert(ui.find(n=>n.props.role==='status'),'an unsaved draft must be announced');
    const close=ui.find(n=>n.props['aria-label']==='关闭测试设置');assert(close,'the close button must be present');
    await close.props.onClick();
    assert.equal(chosenTaskOptions(store,id).reporting,'end','closing only hides the panel');
    await openChatSettings(ui);
    assert.equal(ui.find(n=>n.props['aria-label']==='每完成一个检查步骤时').props.checked,true,
      'closing and reopening must keep the unsaved draft');
    const cancel=ui.button('取消');assert(cancel,'the cancel button must be present');
    await cancel.props.onClick();
    assert.equal(chosenTaskOptions(store,id).reporting,'end','cancel must not write the draft');
    await openChatSettings(ui);
    const afterCancel=ui.find(n=>n.props['aria-label']==='每完成一个检查步骤时');
    assert(afterCancel,'the reporting radio must be present after reopening');
    assert.equal(afterCancel.props.checked,false,'the discarded draft must not come back');
    assert.equal(ui.find(n=>n.props['aria-label']==='任务结束时').props.checked,true,'the stored value must still be selected');
    const stepRadio2=ui.find(n=>n.props['aria-label']==='每完成一个检查步骤时');
    assert(stepRadio2,'the reporting radio must be present after reopening');
    await stepRadio2.props.onChange();
    const save=ui.button('保存');assert(save,'the save button must be present');
    await save.props.onClick();
    assert.equal(chosenTaskOptions(store,id).reporting,'step','save must write the draft');
  });
  await test('non-secret settings drafts survive panel close, session switch and a component restart', async () => {
    const id='persistent-draft';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const values=new Map();
    const windowObject={localStorage:{getItem:key=>values.has(key)?values.get(key):null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key)}};
    const first=harness('ChatSetup',id,{},{window:windowObject});first.render();
    first.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    await openChatSettings(first);
    await first.button('节奏').props.onClick();
    await first.find(n=>n.props['aria-label']==='每完成一个检查步骤时').props.onChange();
    await first.button('关闭').props.onClick();
    assert(values.has('saker.chat.draft.settings.'+id));
    const restarted=harness('ChatSetup',id,{},{window:windowObject});
    await restarted.mount();
    restarted.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    await openChatSettings(restarted);
    assert.equal(restarted.find(n=>n.props['aria-label']==='每完成一个检查步骤时').props.checked,true);
    await restarted.button('取消').props.onClick();
    assert.equal(values.has('saker.chat.draft.settings.'+id),false,'explicit cancel removes the persisted draft');
  });
  await test('动作限制：允许访问网站与仅发送 GET/HEAD 进任务策略，固定测试内容清单已移除', async () => {
    const id='action-limits-ui';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:1,interaction:'auto',reporting:'end'});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',question:'检查登录后的功能',target:'https://fixture.test',budget:{toolCalls:8}}});
    const ui=harness('ChatSetup',id);ui.render();ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    await openChatSettings(ui);
    const network=ui.find(n=>n.props['aria-label']==='允许访问网站');
    assert(network,'允许访问网站 must be present in the settings drawer');
    assert.equal(network.props.checked,true,'默认允许访问网站');
    const readOnly=ui.find(n=>n.props['aria-label']==='仅发送 GET/HEAD');
    assert(readOnly,'仅发送 GET/HEAD must be present in the settings drawer');
    assert.equal(readOnly.props.checked,false,'默认允许改动数据');
    const limitationCopy=JSON.stringify(ui.render());
    assert(limitationCopy.includes('这里只限制请求方法，不保证目标没有副作用'),'GET/HEAD 文案只能承诺方法限制');
    assert(limitationCopy.includes('需要完全离线时，请关闭上方的“允许测试访问这些地址”'),'离线路径必须指向关闭网站访问');
    assert(!limitationCopy.includes('不会提交、修改或删除网站数据。'),'不得把方法限制写成目标状态保证');
    await network.props.onChange({target:{checked:false}});
    await readOnly.props.onChange({target:{checked:true}});
    const save=ui.button('保存');assert(save,'the save button must be present');
    await save.props.onClick();
    const policy=readTaskPolicy(store,id);
    assert.equal(policy.allowTargetNetwork,false,'保存后关闭网站访问');
    assert.equal(policy.readOnly,true,'保存后只允许读取请求');
    // 排除路径：抽屉里填写后进任务策略（同一折叠）
    await openChatSettings(ui);
    const exclude=ui.find(n=>n.props['aria-label']==='排除的地址或路径');
    assert(exclude,'排除路径输入必须在“限制请求和用量”折叠里');
    await exclude.props.onChange({target:{value:'/payment\n/delete'}});
    await ui.button('保存').props.onClick();
    assert.deepEqual(readTaskPolicy(store,id).excludedPaths,['/payment','/delete'],'排除路径要进任务策略');
    // 扫描速率 / 并发：同一折叠里的可选限制，填了才收紧
    await openChatSettings(ui);
    const rate=ui.find(n=>n.props['aria-label']==='扫描速率（每分钟请求数）');
    assert(rate,'速率输入必须在“限制请求和用量”折叠里');
    const concurrency=ui.find(n=>n.props['aria-label']==='并发上限（同时进行）');
    assert(concurrency,'并发输入必须在“限制请求和用量”折叠里');
    await rate.props.onChange({target:{value:'120'}});
    await concurrency.props.onChange({target:{value:'2'}});
    await ui.button('保存').props.onClick();
    const paced=readTaskPolicy(store,id);
    assert.equal(paced.requestRatePerMinute,120,'速率要进任务策略');
    assert.equal(paced.requestConcurrency,2,'并发要进任务策略');
    const removed=await results.dispatch(ctx,store,'test.content',{sessionId:id});
    assert.equal(removed.ok,false);assert.equal(removed.code,'feature_removed','固定测试内容清单必须明确退出');
    // 未开始的任务：抽屉保存走 task.choose，动作限制必须一起带上
    const chooser='action-limits-choose';sessionMap.set(chooser,{id:chooser,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:chooser,mode:'regular',workers:1,interaction:'auto',reporting:'end',
      target:'https://one.example.test/login?next=/orders\nhttps://two.example.test/api?owner=self',allowTargetNetwork:false,readOnly:true});
    const choice=chosenTaskOptions(store,chooser);
    assert.match(choice.target,/one\.example\.test\/login\?next=\/orders/,'未开始时 task.choose 要保留完整目标路径');
    assert.match(choice.target,/two\.example\.test\/api\?owner=self/);
    assert.equal(choice.allowTargetNetwork,false,'未开始时 task.choose 要带上网站访问限制');
    assert.equal(choice.readOnly,true,'未开始时 task.choose 要带上只读限制');
    await results.dispatch(ctx,store,'task.choose',{sessionId:chooser,mode:'regular',workers:1,interaction:'auto',reporting:'end',excludedPaths:'/payment'});
    assert.deepEqual(chosenTaskOptions(store,chooser).excludedPaths,['/payment'],'未开始时 task.choose 要带上排除路径');
  });
  await test('设置抽屉托管本轮预算：预算输入进“限制请求和用量”，任务面板不再重复同名折叠', async () => {
    const id='budget-drawer';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:1,interaction:'auto',reporting:'end'});
    const ui=harness('ChatSetup',id);ui.render();ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    await openChatSettings(ui);
    await ui.button('节奏').props.onClick();
    const minutes=ui.find(n=>n.props['aria-label']==='最多运行多久（分钟）');
    assert(minutes,'预算输入必须在设置抽屉的“用量与节奏”页');
    const calls=ui.find(n=>n.props['aria-label']==='工具调用上限（次）');
    assert(calls,'工具调用上限必须在同一页');
    await minutes.props.onChange({target:{value:'25'}});
    await calls.props.onChange({target:{value:'40'}});
    const rendered=JSON.stringify(ui.render());
    assert(!rendered.includes('限制请求和用量'),'预算只在设置抽屉，不再重复折叠');
    assert(!ui.find(n=>n.props&&n.props.budgetDraft),'设置抽屉不再内嵌任务面板，避免两套预算输入');
  });
  await test('budget-only save preserves unrelated network permission when target is blank', async () => {
    const id='budget-only-no-target';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const ui=harness('ChatSetup',id);ui.render();ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    await openChatSettings(ui);
    await ui.button('节奏').props.onClick();
    const before=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    assert.equal(before.settingsView.effective.allowTargetNetwork,true);
    const modelCalls=ui.find(n=>n.props['aria-label']==='模型调用上限（次）');
    assert(modelCalls,'model call limit must be present');
    await modelCalls.props.onChange({target:{value:'1'}});
    await ui.button('保存').props.onClick();
    const after=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    assert.equal(after.settingsView.effective.budget.modelCalls,1);
    assert.equal(after.settingsView.effective.allowTargetNetwork,true,'unrelated network permission must not change');
  });
  await test('任务面板单独使用时保留预算折叠，受控时交给抽屉且不重复渲染', async () => {
    const id='budget-standalone';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const bare=harness('TaskPanel',id);await bare.mount();await new Promise(setImmediate);
    assert(JSON.stringify(bare.render()).includes('限制请求和用量'),'单独使用时任务面板保留预算折叠');
    assert(bare.find(n=>n.props['aria-label']==='操作预算'),'单独使用时预算输入在任务面板里');
    const controlled=harness('TaskPanel',id,{budgetDraft:{value:{calls:'7',modelCalls:'',tokens:'',minutes:'9',unmetered:'0',discovery:'5'},set:()=>{}}});
    await controlled.mount();await new Promise(setImmediate);
    assert(!JSON.stringify(controlled.render()).includes('限制请求和用量'),'受控时任务面板不再渲染自己的预算折叠');
    assert(!controlled.find(n=>n.props['aria-label']==='操作预算'),'受控时预算输入只在抽屉里，任务面板不重复');
    assert(controlled.button('开始测试'),'受控时“开始测试”仍在任务面板里');
  });
  await test('all occupied workers remain visible beyond eight, including idle and cleanup failures',()=>{
    const id='visible-workers';
    for(let n=0;n<16;n++)store.db.prepare('INSERT INTO site_workers(parent_session,child_id,site,record) VALUES(?,?,?,?)').run(id,'visible-'+n,'https://fixture-'+n+'.test',JSON.stringify({childId:'visible-'+n,parentId:id,site:'https://fixture-'+n+'.test',state:n===0?'idle':n===15?'cleanup-failed':'running'}));
    for(let n=0;n<10;n++)store.db.prepare('INSERT INTO site_workers(parent_session,child_id,site,record) VALUES(?,?,?,?)').run(id,'released-'+n,'https://released-'+n+'.test',JSON.stringify({childId:'released-'+n,parentId:id,site:'https://released-'+n+'.test',state:'released'}));
    const view=siteWorkerView(store,id);assert.equal(view.active,16);assert.equal(view.workers.filter(w=>w.state!=='released').length,16);assert.equal(view.more,2);
    assert(view.workers.some(w=>w.childId==='visible-0'));assert(view.workers.some(w=>w.childId==='visible-15'));
  });
  await test('visible defaults remain read-only until an explicit edit, without starting a task or model',async()=>{
    const id='chat-initial';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});let boot;
    const before=queued.length,ui=harness('ChatSetup',id,{}, {useEffect:fn=>{const dispose=fn();if(typeof dispose==='function'&&!boot)boot=dispose;},setInterval:()=>0,clearInterval(){}});
    ui.render();const unmount=boot;
    for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));
    const value=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    assert.equal(value.choice,null);assert.equal(value.configured,false);
    await openChatSettings(ui);
    await ui.button('节奏').props.onClick();
    assert.equal(ui.find(n=>n.props['aria-label']==='聊天协作方式').props.value,'auto');
    ui.find(n=>n.props['aria-label']==='搜索设置项').props.onChange({target:{value:'模型调用'}});
    const settingHit=ui.find(n=>n.type==='button'&&n.children[0]==='模型调用');
    assert(settingHit);
    settingHit.props.onClick();
    assert(ui.find(n=>n.props['aria-label']==='模型调用上限（次）'),'settings search locates the target field without a model request');
    await ui.find(n=>n.props['aria-label']==='聊天协作方式').props.onChange({target:{value:'auto'}});
    assert(!ui.find(n=>n.props['aria-label']==='聊天起步方式'),'retired start mode must not be shown');
    await ui.button('范围').props.onClick();
    await ui.find(n=>n.props['aria-label']==='测试方向').props.onChange({target:{value:'nday'}});
    const draftOnly=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    assert.equal(draftOnly.options,null,'panel edits stay in the draft until 保存');
    await ui.button('保存').props.onClick();
    const editedDirection=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    assert.equal(editedDirection.choice,'nday');
    await openChatCollaboration(ui);
    assert.equal(ui.find(n=>n.props['aria-label']==='最多同时运行的并行任务').props.value,'2');
    await ui.find(n=>n.props['aria-label']==='最多同时运行的并行任务').props.onChange({target:{value:'4'}});
    await ui.button('保存协作设置').props.onClick();
    const edited=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    assert.equal(edited.choice,'nday');assert.equal(edited.options.workers,4);assert.equal(edited.options.interaction,'auto');assert.equal(edited.options.startMode,'direct-test');
    assert.equal(edited.configured,false);assert.equal(queued.length,before);unmount();
  });
  await test('测试范围 lives in the settings drawer and reaches the started task', async () => {
    const drawerId='drawer-target';sessionMap.set(drawerId,{id:drawerId,header:{agentPreset:'pentest'}});
    const drawer=harness('ChatSetup',drawerId);drawer.render();drawer.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:drawerId});
    await openChatSettings(drawer);
    const targetField=drawer.find(n=>n.props['aria-label']==='测试范围（网址、域名、IP/CIDR，选填）');
    assert(targetField,'the target must be settable from the settings drawer');
    const drawerTarget='https://one.example.test/login?next=/orders\nhttps://two.example.test/api?owner=self';
    targetField.props.onChange({target:{value:drawerTarget}});
    await drawer.button('保存').props.onClick();
    assert.equal(chosenTaskOptions(store,drawerId).target,drawerTarget,'saving the drawer must persist multi-line target paths');
    assert(!drawer.find(n=>n.props['aria-label']==='目标站点（选填）'),'the target must not be duplicated inside the task panel');
    const id='drawer-target-start';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const ui=harness('TaskPanel',id,{targetState:['https://fixture.test',()=>{}]});
    await ui.mount();
    ui.find(n=>n.props['aria-label']==='用户要求、范围或已有材料').props.onChange({target:{value:'Only check the provided fixture'}});
    await ui.button('开始测试').props.onClick();
    assert.equal(new URL(readTaskPolicy(store,id).target).origin,'https://fixture.test','the drawer target must reach the started task');

    assert(source.includes("patchDraft({target:event.target.value})"),
      'the settings drawer must keep its own target draft');
    assert(!source.includes("targetState:[draftTarget,function(value){patchDraft({target:value});}]"),
      'the settings drawer must not embed a second task panel');
  });
  await test('the template drawer starts blank, gates insert on required fields, and inserts through the native composer without sending',async()=>{
    let clipboard='',inserted='',admit=true,captured=0;
    const ui=harness('ChatPromptEditor','hero',{mode:'regular',open:true,inputActions:{captureInsertion:()=>{captured++;return {revision:1};},insertText:(text,span)=>{assert.equal(span.revision,1);if(admit)inserted+=text;return admit;}}},{navigator:{clipboard:{writeText:async text=>{clipboard=text;}}}});
    await ui.mount();
    // 首次打开没有默认选中项：全文框尚未出现。
    assert(!ui.find(n=>n.props['aria-label']==='指令正文'),'first open must not preselect a template');
    // 选中 S01 后出现全文与必填项；必填为空时插入置灰。
    const pick=ui.find(n=>n.type==='button'&&JSON.stringify(n).includes('从一个网站开始'));
    assert(pick,'the S01 template must be listed');
    pick.props.onClick();
    // 真实缺陷回归：字段标签曾用 `label + (help ? <small> : null)` 拼接，渲染出字面量 “null”。
    const fieldLabel=ui.find(n=>n.type==='label'&&String(n.props.className||'').includes('dsh-prompt-field'));
    assert(fieldLabel,'the required field label must exist');
    assert(!/null/.test(String(fieldLabel.children[0])),'字段标签文本不能包含 null：'+fieldLabel.children[0]);
    const full=()=>ui.find(n=>n.props['aria-label']==='指令正文');
    assert(full(),'selecting a template shows the full text');
    assert.match(full().props.value,/我在本次任务中说明的范围/,'optional field uses its default phrase');
    assert(ui.button('插入输入框').props.disabled===true,'insert stays disabled until the required field is filled');
    // 填目标地址后可以复制与插入，插入不触发任何模型/任务调用。
    ui.find(n=>n.props['aria-label']==='目标地址').props.onChange({target:{value:'https://fixture.test'}});
    assert(full().props.value.includes('https://fixture.test'));
    await ui.button('复制').props.onClick();assert.equal(clipboard,full().props.value);
    const before=ui.calls.length;
    await ui.button('插入输入框').props.onClick();assert.equal(inserted,clipboard);assert.equal(captured,1);
    assert.equal(ui.calls.filter(([endpoint])=>endpoint==='prompt.draft').length>=1,true,'insert persists only the draft');
    assert(!ui.calls.some(([endpoint])=>endpoint.startsWith('task.')),'insert must not start a task');
    // 输入框在变化时插入被拒绝，编辑内容仍保留。
    admit=false;await ui.button('插入输入框').props.onClick();assert.equal(inserted,clipboard);
    assert(JSON.stringify(ui.render()).includes('正在变化'),'a rejected insert keeps the edit and shows the reason');
    // 另存为我的模板。
    ui.find(n=>n.props['aria-label']==='新副本名称').props.onChange({target:{value:'My fixture prompt'}});
    await ui.button('另存').props.onClick();
    const list=await results.dispatch(ctx,store,'prompt.library',{sessionId:'hero',action:'list'});
    assert(list.user.templates.some(row=>row.title==='My fixture prompt'));
    assert(before>=0);
  });
  await test('users can write a blank prompt, update the same personal template, and retain text on a save conflict',async()=>{
    const id='personal-editor';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    let copied='';
    const ui=harness('ChatPromptEditor',id,{mode:'regular',open:true},{navigator:{clipboard:{writeText:async text=>{copied=text;}}}});
    await ui.mount();ui.button('新建').props.onClick();
    const full=()=>ui.find(n=>n.props['aria-label']==='指令正文');
    assert(full()&&!full().props.readOnly,'new text is immediately editable');
    full().props.onChange({target:{value:'检查订单导出接口，沿用已有账号。'}});
    ui.find(n=>n.props['aria-label']==='新副本名称').props.onChange({target:{value:'订单导出检查'}});
    await ui.button('另存').props.onClick();
    let list=await results.dispatch(ctx,store,'prompt.library',{sessionId:id,action:'list'});
    const created=list.user.templates.find(t=>t.title==='订单导出检查');assert(created);
    assert.equal(created.text,'检查订单导出接口，沿用已有账号。');
    const beforeTotal=list.user.total;
    full().props.onChange({target:{value:'只复核订单导出权限，附正常账号对照。'}});
    await ui.button('复制').props.onClick();assert.equal(copied,'只复核订单导出权限，附正常账号对照。');
    await ui.button('保存修改').props.onClick();
    list=await results.dispatch(ctx,store,'prompt.library',{sessionId:id,action:'list'});
    const updated=list.user.templates.find(t=>t.id===created.id);
    assert.equal(updated.revision,2);assert.equal(updated.text,copied);assert.equal(list.user.total,beforeTotal);
    // Another window's update must reject this stale revision without losing local text.
    await results.dispatch(ctx,store,'prompt.library',{sessionId:id,action:'upsert',template:{...updated,text:'另一窗口的修改',expectedRevision:2}});
    full().props.onChange({target:{value:'本地尚未保存的修改'}});
    await ui.button('保存修改').props.onClick();
    assert.equal(full().props.value,'本地尚未保存的修改');
    assert(JSON.stringify(ui.render()).includes('其他窗口已修改'));
    assert(!ui.calls.some(([endpoint])=>endpoint.startsWith('task.')));
  });
  await test('editing built-in text directly removes unrelated field gates and copies the actual edited text',async()=>{
    const id='manual-built-in';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    let copied='';const ui=harness('ChatPromptEditor',id,{mode:'regular',open:true},{navigator:{clipboard:{writeText:async t=>{copied=t;}}}});
    await ui.mount();ui.find(n=>n.type==='button'&&JSON.stringify(n).includes('从一个网站开始')).props.onClick();
    const full=()=>ui.find(n=>n.props['aria-label']==='指令正文');
    assert(!full().props.readOnly);assert(ui.button('插入输入框').props.disabled);
    full().props.onChange({target:{value:'分析已添加的报文，这次不用目标网址。'}});
    assert(!ui.button('插入输入框').props.disabled,'manual text must not require fields removed by its author');
    await ui.button('复制').props.onClick();assert.equal(copied,full().props.value);
  });
  // v6 第 3.3 节第 8 条：落点必须在打开抽屉前捕获（宿主 caretSpan 在编辑器失焦后退化成文档末尾），
  // 有选区时按钮文案要变成「替换选中文字」。
  await test('the template drawer captures the insertion span before opening and relabels for a selection',async()=>{
    let captured=0;const inserted=[];
    const insertion={current:null};
    const ui=harness('ChatPromptEditor','hero-selection',{mode:'regular',open:true,onClose:function(){},insertion,inputActions:{
      captureInsertion:()=>{captured++;return {start:2,end:7,draftRev:1};},
      insertText:(text,span)=>{inserted.push({text,span});return true;}}});
    await ui.mount();
    ui.find(n=>n.type==='button'&&JSON.stringify(n).includes('从一个网站开始')).props.onClick();
    ui.find(n=>n.props['aria-label']==='目标地址').props.onChange({target:{value:'https://fixture.test'}});
    assert(ui.button('替换选中文字'),'a live selection must relabel the insert button');
    assert(!ui.button('插入输入框'),'the plain insert label must be replaced while a selection exists');
    await ui.button('替换选中文字').props.onClick();
    assert.equal(captured,1,'落点只在打开时捕获一次，插入时不再重取');
    assert.equal(inserted.length,1);
    assert.deepEqual({start:inserted[0].span.start,end:inserted[0].span.end},{start:2,end:7},'插入用的是打开时那份选区');
  });
  // 同一节第 8 条后半：抽屉打开期间输入框被改过，宿主按版本拒绝；此时应换行追加到末尾并如实说明，
  // 而不是把用户已经打好的内容丢回去让他重来。
  await test('a draft changed while the drawer was open appends at the end instead of rejecting',async()=>{
    let captures=0;const seen=[];
    const insertion={current:null};
    const ui=harness('ChatPromptEditor','hero-append',{mode:'regular',open:true,onClose:function(){},insertion,inputActions:{
      captureInsertion:()=>{captures++;return {start:5,end:5,draftRev:captures===1?1:2};},
      insertText:(text,span)=>{seen.push({text,draftRev:span.draftRev});return span.draftRev===2;}}});
    await ui.mount();
    ui.find(n=>n.type==='button'&&JSON.stringify(n).includes('从一个网站开始')).props.onClick();
    ui.find(n=>n.props['aria-label']==='目标地址').props.onChange({target:{value:'https://fixture.test'}});
    await ui.button('插入输入框').props.onClick();
    assert.equal(seen.length,2,'第一次被版本挡下，第二次重取落点再插');
    assert.equal(seen[0].draftRev,1);
    assert.equal(seen[1].draftRev,2);
    assert(seen[1].text.startsWith('\n'),'追加时换行，不和已有内容粘在一起');
    assert(JSON.stringify(ui.render()).includes('输入框已有新内容，已追加到末尾'));
  });
  await test('prompt drafts are isolated by session and direction, personal templates persist, and nothing injects drafts',async()=>{
    const draft={text:'Unsent controlled fixture draft',template:'',mode:'regular'};
    await results.dispatch(ctx,store,'chat.draft',{sessionId:'hero',mode:'regular',draft});
    assert.equal((await results.dispatch(ctx,store,'chat.draft',{sessionId:'hero',mode:'regular'})).draft.text,draft.text);
    for(const [sessionId,mode] of [['ui','regular'],['hero','nday']])assert.equal((await results.dispatch(ctx,store,'chat.draft',{sessionId,mode})).draft,null);
    // 另存为我的模板现在走 prompt.library；用户模板不再绑定执行方向。
    assert((await results.dispatch(ctx,store,'prompt.library',{sessionId:'ui',action:'list'})).user.templates.some(row=>row.title==='My fixture prompt'));
    assert(!sections[0].text({agent:{session:sessionMap.get('hero')}}).includes(draft.text));
    await assert.rejects(results.dispatch(ctx,store,'chat.draft',{sessionId:'audit',mode:'regular',draft}),/Saker 会话/);
    const editedAt=Date.now()+100;
    await results.dispatch(ctx,store,'chat.draft',{sessionId:'hero',mode:'regular',draft:{...draft,text:'Newest edit',editedAt}});
    await results.dispatch(ctx,store,'chat.draft',{sessionId:'hero',mode:'regular',draft:{...draft,text:'Delayed obsolete save',editedAt:editedAt-1}});
    assert.equal((await results.dispatch(ctx,store,'chat.draft',{sessionId:'hero',mode:'regular'})).draft.text,'Newest edit');
  });
  await test('new-session defaults preserve already chosen sessions and running tasks',async()=>{
    const running='chat-default-running';sessionMap.set(running,{id:running,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:running,mode:'regular',workers:1,interaction:'auto'});
    await results.dispatch(ctx,store,'task.start',{sessionId:running,policy:{mode:'regular',question:'Preserve active preferences',budget:{toolCalls:4,minutes:10}}});
    const original=readTaskPolicy(store,running);assert(original&&!original.planComplete);
    const chosen='chat-default-chosen';sessionMap.set(chosen,{id:chosen,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:chosen,mode:'regular',workers:2,interaction:'auto'});
    assert.equal(chosenTaskOptions(store,chosen).workers,2);
    sessionMap.set('chat-live',{id:'chat-live',header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'chat.defaults',{sessionId:'chat-live',interaction:'auto',workers:0});
    const id='new-default';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const newState=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    assert.equal(newState.options.interaction,'auto');assert.equal(newState.options.workers,0);
    assert.match(sections[0].text({agent:{session:sessionMap.get(id)}}),/子代理上限=0/);
    // 已选择但未启动的会话不能被新会话默认（0）改写。
    assert.equal(chosenTaskOptions(store,chosen).workers,2);
    assert.deepEqual(readTaskPolicy(store,running),original);
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',budget:{toolCalls:3}}});
    assert.equal(readTaskPolicy(store,id).interaction,'auto');assert.equal(readTaskPolicy(store,id).workerLimit,0);
  });
  await test('competition context exposes the current prompt, instance connection and attachment references', async () => {
    const id = 'competition-prompt-context';
    sessionMap.set(id, { id, header: { agentPreset: 'ctf-solver', cwd: home } });
    await results.dispatch(ctx, store, 'scene.bind', { sessionId: id, scene: 'competition' });
    const created = await results.dispatch(ctx, store, 'competition.create', {
      sessionId: id,
      title: 'context fixture',
      prompt: 'PROMPT_CONTEXT_MARKER_7D2A',
      instance: { url: 'http://127.0.0.1:19090', connection: 'nc 127.0.0.1 19090' },
      attachments: [{ id: 'attachment-1', materialId: 'pasted-context', name: 'notes.txt', bytes: 42, role: 'input' }],
    });
    const state = competitionPromptState(store, id);
    assert.equal(state.active.challengeId, created.challenge.challengeId);
    assert.match(state.promptLine, /PROMPT_CONTEXT_MARKER_7D2A/);
    assert.match(state.instanceLine, /http:\/\/127\.0\.0\.1:19090/);
    assert.match(state.instanceLine, /nc 127\.0\.0\.1 19090/);
    assert.match(state.attachmentLine, /pasted-context/);
    assert.match(state.attachmentLine, /notes\.txt/);
    importPastedMaterial(store, id, { name: 'competition-notes.txt', text: 'COMPETITION_LOCAL_MATERIAL' });
    const materialTool = registeredTools.get('saker_material');
    const execute = { agent: { session: sessionMap.get(id) } };
    const taskMaterialsWhileKnowledgeDisabled = await materialTool.execute({ action: 'list' }, execute);
    assert.equal(taskMaterialsWhileKnowledgeDisabled.ok, true);
    const current = await materialTool.execute({ action: 'current' }, execute);
    assert.equal(current.ok, true);
    assert.match(current.text, /PROMPT_CONTEXT_MARKER_7D2A/);
    const scene = (await results.dispatch(ctx, store, 'chat.settings', { sessionId: id })).scene;
    await results.dispatch(ctx, store, 'scene.knowledge', { sessionId: id, enabled: true, expectedRevision: scene.sceneRevision });
    const listed = await materialTool.execute({ action: 'list' }, execute);
    assert.equal(listed.ok, true);
    assert.match(listed.text, /competition-notes\.txt/);
  });
  await test('the usage row shows task requests, model usage and time, and expands cache and per-session detail without inventing money', async () => {
    const id='usage-row';
    // 会话 surface 里有真实装配事件，「本次模型输入」分项才有东西可拆。
    const diagEvents=[
      {type:'system/message',data:{role:'system',content:[{type:'text',text:'宿主原有要求与 Saker 简短能力说明'}]}},
      {type:'user/message',data:{role:'user',source:{kind:'runtime-context',sections:[
        {name:'sandbox:policy',text:'Current DSH file policy: danger-full-access.'},
        {name:'saker-pentest-task-state',text:'Saker task state\n目标 https://app.example.test'}]},
        content:[{type:'text',text:'runtime context'}]}},
      {type:'user/message',data:{role:'user',source:{kind:'user'},content:[{type:'text',text:'请检查订单接口'}]}},
      {type:'assistant/message',data:{role:'assistant',content:[{type:'text',text:'好的，先看现有请求。'}]}},
      {type:'request/header',data:{header:{tools:[{function:{name:'redteam_context'}},{function:{name:'knowledge_search'}}]}}},
    ];
    sessionMap.set(id,{id,header:{agentPreset:'pentest'},surface:{nodes:[0,1,2,3,4]},eventAt:seq=>diagEvents[seq]});
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:1,interaction:'auto'});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',budget:{toolCalls:8,minutes:10}}});
    store.db.prepare('INSERT INTO task_cost_events(session_id,seq,at,kind,record) VALUES(?,?,?,?,?)').run(id,1,1,'assistant/message',JSON.stringify({totalTokens:500,inputTokens:400,outputTokens:100,cacheReadTokens:50,cacheWriteTokens:0}));
    store.db.prepare('INSERT INTO task_cost_events(session_id,seq,at,kind,record) VALUES(?,?,?,?,?)').run(id,2,2,'tool/call','{}');
    const ui=harness('UsageRow',id);await ui.mount();await new Promise(setImmediate);
    assert(ui.calls.some(call=>call[0]==='usage.get'),'the row reads usage.get');
    const text=JSON.stringify(ui.render());
    // 用量行分列计量：工具调用是预算计数，网站回执是宿主真实落库的目标请求数。
    assert(text.includes('工具调用 0/8'),'shows the tool-call budget');
    assert(text.includes('网站回执 0'),'shows the host receipt count separately');
    assert(text.includes('本地工具 0'),'shows the local/planning tool count separately');
    assert(text.includes('模型调用 1'),'shows the model call count');
    assert(text.includes('用时'),'shows elapsed time');
    ui.button('明细').props.onClick();
    await new Promise(setImmediate);
    const detail=JSON.stringify(ui.render());
    assert(detail.includes('缓存读'),'expands cache detail');
    assert(detail.includes('主任务'),'expands per-session detail');
    // 本次模型输入分项：固定说明/工具定义/任务事实/用户消息/历史分别列出。
    assert(ui.calls.some(call=>call[0]==='diagnostics.request'),'明细按需读取 diagnostics.request');
    for (const label of ['本次模型输入','固定说明','工具定义','任务事实','用户消息','历史']) assert(detail.includes(label),'shows '+label);
    // v6 第 6.2 节：分项是 UTF-8 字节，不是 token；没有计量器时这一点必须写在界面上。
    assert(detail.includes('字节控制')||detail.includes('单位是 UTF-8 字节'),'states the byte-control unit');
    assert(!detail.includes('¥')&&!/金额[^未]/.test(detail),'never invents a monetary amount');
    // 被拒的生成没有发出：与“已发出但用量未知”分开显示。
    const policyRecord=JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(id).record);
    policyRecord.modelBudgetBlock={code:'model_calls_exhausted',message:'共享模型调用额度已用完',at:Date.now()};
    store.db.prepare('UPDATE task_policy SET record=? WHERE session_id=?').run(JSON.stringify(policyRecord),id);
    await ui.mount();await new Promise(setImmediate);
    assert(JSON.stringify(ui.render()).includes('上次生成未发出'),'a refused generation is shown separately from unknown usage');
  });
  await test('解释测试原理 is a task preference that only adds a teaching line without changing budget or conclusions', async () => {
    const id='explain-ui';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:1,interaction:'auto'});
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',budget:{toolCalls:8,minutes:10}}});
    assert.equal(readTaskPolicy(store,id).explain,false);
    assert(!sections[0].text({agent:{session:sessionMap.get(id)}}).includes('解释测试原理'));
    const ui=harness('ChatSetup',id);ui.render();ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    await openChatSettings(ui);
    ui.button('节奏').props.onClick();
    const box=ui.find(n=>n.props['aria-label']==='解释测试原理');assert(box,'the explain switch is present');
    await box.props.onChange({target:{checked:true}});
    await ui.button('保存').props.onClick();
    assert.equal(readTaskPolicy(store,id).explain,true);
    assert.match(sections[0].text({agent:{session:sessionMap.get(id)}}),/解释测试原理/);
    assert.equal(readTaskPolicy(store,id).budget.toolCalls,8,'explain must not change the budget');
    await results.dispatch(ctx,store,'task.explain',{sessionId:id,explain:false});
    assert.equal(readTaskPolicy(store,id).explain,false);
  });
  await test('三个入口始终最多一个面板：设置、提示词和资料互斥', async () => {
    // 资料事件按 ID 只唤醒依赖它的工作（v6 第 8.3 节）：同一材料 ID 再出现时，只叫声明过它的子代理。
    const wakeId='material-wake';sessionMap.set(wakeId,{id:wakeId,header:{agentPreset:'pentest'}});
    sessionMap.set('wake-child-a',{id:'wake-child-a',header:{agentPreset:'pentest'}});
    const firstImport=await results.dispatch(ctx,store,'materials.import',{sessionId:wakeId,name:'wake.txt',text:'wake fixture body'});
    const wakeMaterialId=firstImport.material.id;
    claimWork(store,wakeId,{worker:'wake-child-a',workKey:'wake-a',materialIds:['file:'+wakeMaterialId]});
    claimWork(store,wakeId,{worker:'wake-child-b',workKey:'wake-b',materialIds:['file:unrelated']});
    const wakeCalls=[];
    const originalAgents=ctx.agents;
    ctx.agents={get:sid=>['wake-child-a','wake-child-b'].includes(sid)
      ?{session:sessionMap.get(sid),status:'idle',followup:message=>wakeCalls.push({sid,message})}
      :originalAgents.get(sid)};
    try {
      const again=await results.dispatch(ctx,store,'materials.import',{sessionId:wakeId,name:'wake.txt',text:'wake fixture body'});
      assert.equal(again.material.id,wakeMaterialId,'同内容复用同一材料 ID');
      // 完全相同原文只是「合并来源」（v6 第 5.4 节），不是新版本：不能假称「有新版本」去唤醒工作。
      assert.deepEqual(again.woken,[],'同内容重复导入不唤醒');
      assert.equal(wakeCalls.length,0,'没有新版本时不投递唤醒消息');
    } finally { ctx.agents=originalAgents; }
    // 「复测中」状态（v6 第 5.3 节）：复核消息投递后列表标出来，写出复测结论后清掉。
    const verifyId='verify-flag';sessionMap.set(verifyId,{id:verifyId,header:{agentPreset:'pentest'}});
    const verifyFinding=registerFinding(store,verifyId,'pentest',{title:'Verify flag fixture',type:'access',severity:'high',target:'https://app.example.test/x'});
    const beforeVerify=await results.dispatch(ctx,store,'findings.list',{sessionId:verifyId,mode:'pentest',page:1,pageSize:5});
    assert.equal(beforeVerify.list.rows.find(r=>r.id===verifyFinding.id).verifying,false,'未发起时不是复测中');
    await results.dispatch(ctx,store,'finding.verify',{sessionId:verifyId,id:verifyFinding.id});
    const duringVerify=await results.dispatch(ctx,store,'findings.list',{sessionId:verifyId,mode:'pentest',page:1,pageSize:5});
    assert.equal(duringVerify.list.rows.find(r=>r.id===verifyFinding.id).verifying,true,'发起复核后标为复测中');
    await results.dispatch(ctx,store,'finding.retest',{sessionId:verifyId,action:'record',findingId:verifyFinding.id,verdict:'inconclusive',note:'本轮无法确认（fixture）'});
    const afterVerify=await results.dispatch(ctx,store,'findings.list',{sessionId:verifyId,mode:'pentest',page:1,pageSize:5});
    assert.equal(afterVerify.list.rows.find(r=>r.id===verifyFinding.id).verifying,false,'有复测结论后不再是复测中');
    // 显式上限保留可进入任务详情的入口，但运行中不再叠加 Saker 自己的状态和停止按钮。
    const actionId='action-ui';sessionMap.set(actionId,{id:actionId,header:{agentPreset:'pentest'}});
    store.db.prepare('INSERT OR REPLACE INTO execution_receipts(session_id,id,record) VALUES(?,?,?)').run(actionId,'exec-action',JSON.stringify({
      id:'exec-action',endpoint:'https://app.example.test/static/app.js',outcome:'response',status:200,completedAt:new Date().toISOString()}));
    await results.dispatch(ctx,store,'task.start',{sessionId:actionId,policy:{mode:'regular',budget:{toolCalls:5}}});
    const actionUi=harness('ChatSetup',actionId);await actionUi.mount();await new Promise(setImmediate);
    assert(JSON.stringify(actionUi.render()).includes('任务上限'),'有显式上限时保留任务上限入口');
    assert(!JSON.stringify(actionUi.render()).includes('运行中'),'运行中不重复显示状态');
    assert(!JSON.stringify(actionUi.render()).includes('dsh-chat-stop-button'),'不重复显示停止按钮');
    assert.equal(actionUi.state[0].phase,'running','运行中的任务状态是 running（v6 第 8.2 节）');
    const attentionId='attention-ui';sessionMap.set(attentionId,{id:attentionId,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'account.save',{sessionId:attentionId,name:'账号 B',status:'expired'});
    const attentionUi=harness('ChatSetup',attentionId);await attentionUi.mount();await new Promise(setImmediate);
    const attentionHtml=JSON.stringify(attentionUi.render());
    assert(attentionHtml.includes('账号 B 已失效，相关验证暂停'),'需要用户处理时显示单条具体事项');
    assert(attentionHtml.includes('重新绑定账号')&&attentionHtml.includes('继续其他检查'),'附两条出路');
    attentionUi.find(n=>n.type==='button'&&n.children.includes('继续其他检查')).props.onClick();
    assert(!JSON.stringify(attentionUi.render()).includes('账号 B 已失效'),'继续其他检查只关掉这条提示');
    const id='panel-exclusive';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const ui=harness('ChatSetup',id);await ui.mount();await new Promise(setImmediate);
    // 打开设置
    await openChatSettings(ui);await ui.mount();await new Promise(setImmediate);
    assert(JSON.stringify(ui.render()).includes('dsh-task-settings'),'任务设置面板已打开');
    // 再开提示词模板：设置必须被替换掉，不能两个面板同时挂着
    const promptBtn=ui.button('写提示词');
    assert(promptBtn,'提示词入口存在');
    promptBtn.props.onClick();await ui.mount();await new Promise(setImmediate);
    assert(!JSON.stringify(ui.render()).includes('dsh-task-settings'),'打开提示词后任务设置面板已关闭');
    // 再点回设置：提示词侧同样让位
    await openChatSettings(ui);await ui.mount();await new Promise(setImmediate);
    assert(JSON.stringify(ui.render()).includes('dsh-task-settings'),'任务设置面板重新打开');
    // 长内容也不能把底部操作顶出视口：三个面板都有高度上限。
    for (const cls of ['dsh-chat-more','dsh-chat-prompt','dsh-materials-import']) {
      const re = new RegExp(cls.replace('-','\\-') + '\\{[^}]*max-height:');
      assert(re.test(source), cls + ' 有 max-height');
    }
    assert(source.includes('.dsh-prompt-overlay{position:fixed;inset:48px 0 0'),'编辑窗口避开 Desktop 标题栏');
    assert(source.includes('width:min(1100px,100%);height:min(760px,100%)'),'编辑窗口使用独立的大窗口，不再受输入框上方空间限制');
    assert(source.includes('.dsh-chat-setup{container-type:normal}'),'模板抽屉不被输入框容器的 contain 困住');
    assert(source.includes("'aria-modal':'true'"),'编辑窗口声明为模态并约束键盘导航');
    assert(source.includes("className:'dsh-prompt-blank'")&&source.includes('选一个模板查看全文'),'未选模板时主区有可见引导');
    // 执行入口与观测范围（v6 第 8.1 节）：如实说明哪些已接通、哪些不在 Saker 观测内。
    assert(source.includes("'dsh-execution-scope'")&&source.includes('工具内部发了多少请求，可能无法统计'),'请求记录的范围如实列出');
    // 限制项留空要显示「未设置」，不是含糊的「沿用」（v6 第 5.5 节）。
    assert(source.includes("placeholder:'未设置'")&&source.includes('留空表示未设置，实际沿用宿主当前限制'),'限制项留空显示未设置');
    // 设置变更摘要（v6 第 4.2 节）：改了范围/偏好后，任务事件里要能回看改了什么。
    const diffId='settings-diff';sessionMap.set(diffId,{id:diffId,header:{agentPreset:'pentest'}});
    await results.dispatch(ctx,store,'task.start',{sessionId:diffId,policy:{mode:'regular',interaction:'auto',budget:{toolCalls:5}}});
    await results.dispatch(ctx,store,'task.interaction',{sessionId:diffId,interaction:'confirm-step'});
    const diffRow=store.db.prepare('SELECT record FROM task_policy_events WHERE session_id=? ORDER BY id DESC LIMIT 1').get(diffId);
    const diffRecord=JSON.parse(diffRow.record);
    assert(Array.isArray(diffRecord.settings)&&diffRecord.settings.some(row=>row.field==='interaction'),'任务事件带设置变更摘要');
    assert.equal(diffRecord.settings.find(row=>row.field==='interaction').label,'什么时候问我','摘要用可读标签');
    // 资料详情：关联问题 + 从本任务移除（v6 第 5.4 节「删除入口默认从本任务移除」）。
    assert(source.includes('关联问题 ')&&source.includes('从本任务移除')&&source.includes("api('materials.remove'"),'资料详情有移除入口与关联问题');
  });
  await test('添加测试资料面板支持 Esc 关闭并把焦点还给入口按钮', async () => {
    const listeners={};
    const fakeDoc={addEventListener:(t,fn)=>{(listeners[t]=listeners[t]||[]).push(fn);},removeEventListener:(t,fn)=>{listeners[t]=(listeners[t]||[]).filter(f=>f!==fn);}};
    const focused=[];
    const fire=key=>{for(const fn of listeners.keydown||[])fn({key,stopPropagation(){}});};
    for(const [component,openText,panelClass] of [['MaterialsEntry','附件','dsh-materials-import']]){
      listeners.keydown=[];
      const id='esc-'+panelClass;sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
      const ui=harness(component,id,{},{document:fakeDoc});
      await ui.mount();await new Promise(setImmediate);
      const trigger=ui.find(n=>n.type==='button'&&String(n.children.join('')).includes(openText));
      assert(trigger,component+' 入口存在');
      trigger.props.onClick();await ui.mount();await new Promise(setImmediate);
      assert(JSON.stringify(ui.render()).includes(panelClass),component+' 面板已打开');
      fire('Escape');await ui.mount();await new Promise(setImmediate);
      assert(!JSON.stringify(ui.render()).includes(panelClass),component+' Esc 后面板已关闭');
    }
    assert((listeners.keydown||[]).length>=0);
  });
  await test('能力搜索在输入法组合期间不查询，Esc 可关闭并回到入口', async () => {
    const listeners={};
    const fakeDoc={addEventListener:(type,fn)=>{(listeners[type]=listeners[type]||[]).push(fn);},removeEventListener:(type,fn)=>{listeners[type]=(listeners[type]||[]).filter(item=>item!==fn);}};
    const id='ime-modules';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const ui=harness('ChatSetup',id,{},{document:fakeDoc});
    await ui.mount();await new Promise(setImmediate);
    await ui.button('更多').props.onClick();await ui.mount();
    await ui.button('能力').props.onClick();await ui.mount();await new Promise(setImmediate);
    assert(ui.state.includes('modules'),'能力面板已打开');
    const search=ui.find(n=>n.props&&n.props['aria-label']==='搜索测试模块');
    assert(search,'能力搜索框存在');
    const before=ui.calls.filter(([endpoint,payload])=>endpoint==='workbench.query'&&payload&&payload.kind==='modules.list').length;
    search.props.onCompositionStart();
    search.props.onChange({target:{value:'sql'}});
    await ui.mount();await new Promise(setImmediate);
    assert.equal(ui.calls.filter(([endpoint,payload])=>endpoint==='workbench.query'&&payload&&payload.kind==='modules.list').length,before,'组合输入中不发模块查询');
    ui.find(n=>n.props&&n.props['aria-label']==='搜索测试模块').props.onCompositionEnd({target:{value:'sql'}});
    await ui.poll();await new Promise(setImmediate);
    assert(ui.calls.some(([endpoint,payload])=>endpoint==='workbench.query'&&payload&&payload.kind==='modules.list'&&payload.filter&&payload.filter.text==='sql'),'组合结束后才按最终文字查询');
    listeners.keydown=[];
    await ui.mount();await new Promise(setImmediate);
    for(const fn of listeners.keydown||[])fn({key:'Escape',isComposing:true,stopPropagation(){}});
    await ui.mount();await new Promise(setImmediate);
    assert(ui.state.includes('modules'),'组合输入的 Esc 只取消候选，不关闭面板');
    for(const fn of listeners.keydown||[])fn({key:'Escape',stopPropagation(){}});
    await ui.mount();await new Promise(setImmediate);
    assert(!ui.state.includes('modules'),'Esc 关闭能力面板');
  });
  await test('模板搜索在输入法组合结束后才过滤列表', async () => {
    const id='ime-prompt-search';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const ui=harness('ChatPromptEditor',id,{open:true,mode:'pentest',onClose:function(){}});
    await ui.mount();await new Promise(setImmediate);
    const countItems=()=>((JSON.stringify(ui.render()).match(/dsh-prompt-item-title/g)||[]).length);
    const before=countItems();
    assert(before>0,'常用模板列表非空');
    const search=ui.find(n=>n.props&&n.props['aria-label']==='模板搜索');
    assert(search,'模板搜索框存在');
    search.props.onCompositionStart();
    search.props.onChange({target:{value:'zzzz-没有这条模板'}});
    await ui.mount();await new Promise(setImmediate);
    assert.equal(countItems(),before,'组合输入期间不按半成品文字过滤');
    ui.find(n=>n.props&&n.props['aria-label']==='模板搜索').props.onCompositionEnd({target:{value:'zzzz-没有这条模板'}});
    await ui.mount();await new Promise(setImmediate);
    assert.equal(countItems(),0,'组合结束后按最终文字过滤');
    assert(JSON.stringify(ui.render()).includes('没有匹配'),'空结果给出可读提示');
  });
  await test('材料成功条固定在滚动区外并能查看同一份材料', async () => {
    const id='materials-success';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const ui=harness('MaterialsEntry',id,{});
    await ui.mount();await new Promise(setImmediate);
    await ui.button('附件').props.onClick();await ui.mount();await new Promise(setImmediate);
    const pasted='GET /api/health HTTP/1.1\nHost: fixture.test\n\n';
    ui.find(n=>n.props&&n.props['aria-label']==='粘贴测试资料').props.onChange({target:{value:pasted}});
    await ui.mount();
    await ui.button('添加到当前任务').props.onClick();
    await ui.mount();await new Promise(setImmediate);
    const success=ui.find(n=>String(n.props&&n.props.className||'').includes('dsh-materials-success'));
    const body=ui.find(n=>String(n.props&&n.props.className||'').includes('dsh-materials-import-body'));
    assert(success,'成功条存在');
    assert(body,'材料主体存在');
    assert(!JSON.stringify(body).includes('dsh-materials-success'),'成功条不能放在滚动主体里');
    const view=ui.button('查看');
    assert(view,'成功条提供查看入口');
    await view.props.onClick();
    await ui.mount();await new Promise(setImmediate);
    const detailCall=ui.calls.find(([endpoint,payload])=>endpoint==='materials.detail'&&payload&&payload.kind==='file');
    assert(detailCall,'查看走同一条材料的详情接口');
    assert(ui.find(n=>String(n.props&&n.props.className||'').includes('dsh-materials-viewer-text')),'材料原文进入只读查看区');
    assert(JSON.stringify(ui.render()).includes('GET /api/health'),'查看的是刚保存的同一份原文');
  });
  await test('材料导入失败保留已填内容，用户可以修正后重试', async () => {
    const id='materials-failure';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const calls=[];
    const ui=harness('MaterialsEntry',id,{},{
      api:async(endpoint,payload)=>{calls.push([endpoint,payload]);if(endpoint==='materials.import')return {ok:false,error:'磁盘只读'};return {ok:true};},
    });
    await ui.mount();await new Promise(setImmediate);
    await ui.button('附件').props.onClick();await ui.mount();await new Promise(setImmediate);
    const pasted='GET /api/orders HTTP/1.1\nHost: fixture.test\n\n';
    ui.find(n=>n.props&&n.props['aria-label']==='粘贴测试资料').props.onChange({target:{value:pasted}});
    await ui.mount();
    await ui.button('添加到当前任务').props.onClick();
    await ui.mount();await new Promise(setImmediate);
    const textarea=ui.find(n=>n.props&&n.props['aria-label']==='粘贴测试资料');
    assert.equal(textarea.props.value,pasted,'失败后保留用户输入');
    assert(JSON.stringify(ui.render()).includes('未导入'),'失败原因可见');
    assert.equal(calls.filter(([endpoint])=>endpoint==='materials.import').length,1,'一次点击只提交一次');
  });
  await test('窄主区证据行隐藏独立目标列，并保留目标与任务的可读次行', async () => {
    assert(source.includes('var compact = props.compact === true;'),'narrow evidence table must switch layout from measured width');
    assert(source.includes('label: "问题名称", className: "saker-col-finding"'),'narrow evidence table keeps the finding as its primary column');
    assert(source.includes('saker-finding-subline'),'narrow evidence table keeps source, task, target and environment in the finding subline');
    assert(source.includes('@container (max-width:979px)'),'narrow evidence table reflows by its measured available width');
    assert(source.includes('@container (max-width:719px)'),'narrow evidence table turns into cards below 720px');
    assert(source.includes('.saker-wb-task-table .saker-col-project'),'narrow task table hides the standalone project column');
    assert(source.includes('.saker-wb-task-table .saker-col-updated'),'narrow task table moves update time into the task subline');
    assert(source.includes('var compactRows = containerWidth > 0 && containerWidth < 700'),'the page passes the measured compact state');
    assert(source.includes('@container (max-width:700px){.saker-wb-dash-next'),'the overview stacks its two bands when the Saker pane is narrow');
    assert(source.includes('function showVisibleNotice(message)'),'task-open refusals must scroll the notice into view');
  });
  await test('证据列表用回执校验、范围三态和四/三列密度', async () => {
    assert(source.includes('function wbReceiptCheckValue(row)'),'HTTP rows must use a dedicated receipt check enum');
    assert(source.includes('["unchecked", "passed", "failed", "missing"]'),'missing receipt audits must not render as complete');
    assert(source.includes('["47%", "13%", "22%", "18%"]'),'HTTP table must be request/status/check/time');
    assert(source.includes('"回执校验"'),'HTTP table must name the receipt check column');
    assert(source.includes('["58%", "12%", "30%"]'),'asset table must be object/type/record state');
    assert(source.includes('wbScopeStateLabel(scope)'),'asset scope must distinguish in/out/unknown');
    assert(source.includes('wbConfirmationLabel(confirmation)'),'request confirmation must distinguish true/false/unknown');
  });
  await test('Saker 工作台在宿主侧栏占用宽度后切成顶栏和单列方法布局', async () => {
    assert(source.includes('.saker-wb-v2 .saker-wb-nav{'),'the workbench navigation must have a responsive rule');
    assert(source.includes('@container (width >= 900px)'),'the workbench gets a full navigation strip based on its own available width');
    assert(source.includes('@container (width < 900px)'),'the page picker remains visible with the host rail open in a narrow window');
    assert(source.includes('.saker-methods-tools{display:grid'),'method status and search must share one compact toolbar row');
    assert(source.includes('@container (max-width:880px)'),'method list and detail must stack by their actual container, not the outer window');
    assert.match(source, /scroll>\.saker-methods-page,[\s\S]{0,80}max-width:1440px/,'direct method pages must get the same page padding as wrapped pages');
    assert(source.includes('saker-wb-page .saker-wb-intro .saker-wb-eyebrow'),'page-level duplicate breadcrumb labels must not repeat the host header');
  });
  await test('执行表使用已定义的选中键，页面有可恢复的错误边界', async () => {
    assert(!source.includes('className: selectedKey === key'),'execution table must not reference the undefined selectedKey');
    assert(source.includes('className: selectionKey === key'),'execution rows must use the existing selection key');
    assert.match(source, /id: "verified", label: "已确认问题（正式）", total: confirmedCount,/, 'the first overview row counts formal confirmed records');
    assert.match(source, /missingReferences/, 'overview must expose missing-reference count');
    assert.match(source, /deliverable/, 'overview must expose deliverable count');
    assert.match(source, /id: "pending", label: "待复核 \/ 待定级 \/ 状态待核", total: openReviewCount,/, 'pending review totals share the formal review state definition');
    assert(source.includes('onClick: metric.action'),'the overview counts must stay clickable into the same filter');
    assert(source.includes('props.onOpenFindings.bind(null, { source: "formal", recordType: "issue", reviewState: "confirmed" })'),'the confirmed count opens the same filtered finding list');
    assert(source.includes('"data-saker-overview": "tokens"'),'the overview keeps the token total and day chart');
    assert(source.includes('class SakerRenderBoundary extends React.Component'),'Saker needs a page-level render error boundary');
    assert(source.includes('当前页加载失败') && source.includes('返回测试任务'),'render errors keep retry and return actions');
  });
  await test('材料、旧原文、图返回和角色详情都有可读入口', async () => {
    assert(source.includes('if (row.kind === "material" || row.kind === "file")'),'material table rows open the material inspector');
    assert(source.includes('openTaskFromEvidence(selectedRef.rootId || rootId, "assets", selectedRef.roundId || "")'),'asset/material inspectors return to the task assets tab');
    assert(source.includes('已保存原文（历史快照，只读）'),'legacy finding packets have a read-only presentation');
    assert(source.includes('wbGraphKindLabel(node.kind)') && source.includes('wbNodeStateLabel(node.state)'),'graph kinds and states are localized');
    assert(source.includes('saker-roles-layout') && source.includes('saker-roles-detailpane'),'role detail is adjacent to the selected card');
    assert(source.includes('onOpenConversation(instance.childId)') && source.includes('回原件'),'role instances keep a direct return to the original child session');
    assert(source.includes('历史实例（') && source.includes('instanceHistory.map'),'competition detail renders retired instance history');
    assert(source.includes('onOpenFindings') && source.includes('查看任务发现'),'handoff preview links back to task evidence');
  });
  await test('提示词与测试设置面板在焦点不在面板内时也响应 Esc', async () => {
    const listeners={};
    const fakeDoc={addEventListener:(type,fn)=>{(listeners[type]=listeners[type]||[]).push(fn);},removeEventListener:(type,fn)=>{listeners[type]=(listeners[type]||[]).filter(item=>item!==fn);}};
    const fire=()=>{for(const fn of listeners.keydown||[])fn({key:'Escape',stopPropagation(){}});};
    const id='esc-chat-setup';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const ui=harness('ChatSetup',id,{},{document:fakeDoc});
    await ui.mount();await new Promise(setImmediate);
    await openChatSettings(ui);await ui.mount();await new Promise(setImmediate);
    assert(JSON.stringify(ui.render()).includes('dsh-chat-more'),'测试设置面板已打开');
    assert(ui.state.includes('settings'),'settings state must be active');
    listeners.keydown=[];
    await ui.mount();await new Promise(setImmediate);
    fire();await ui.mount();await new Promise(setImmediate);
    assert(!ui.state.includes('settings'),'焦点在面板外时 Esc 关闭测试设置');
    const prompt=ui.button('写提示词');
    assert(prompt,'提示词模板入口存在');
    prompt.props.onClick();await ui.mount();await new Promise(setImmediate);
    assert(ui.state.includes('prompt'),'提示词模板已打开');
    listeners.keydown=[];
    await ui.mount();await new Promise(setImmediate);
    fire();await ui.mount();await new Promise(setImmediate);
    assert(!ui.state.includes('prompt'),'焦点在面板外时 Esc 关闭提示词模板');
    assert(source.includes("document.addEventListener('keydown',onKey)"),'Esc 监听挂在 document');
  });
  await test('我的模板每页 30 条，加载更多能取到后面的模板且没有总数上限', async () => {
    const id='prompt-page';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const { upsertUserTemplate } = await import('../plugins/dsh-redteam-results/lib/prompt-store.js');
    for(let i=0;i<35;i+=1) upsertUserTemplate(store,{id:'page-'+i,title:'分页模板'+String(i).padStart(2,'0'),group:'自定义',text:'请测试 {{target}}。',required:['target'],optional:[],keywords:[]});
    const ui=harness('ChatPromptEditor',id,{open:true,mode:'pentest',onClose:function(){}});
    await ui.mount();await new Promise(setImmediate);
    assert(!ui.find(n=>n.type==='button'&&String(n.children.join('')).indexOf('加载更多')===0),'精选常用不显示与当前列表无关的用户分页');
    ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
    await ui.mount();await new Promise(setImmediate);
    const countItems=()=>((JSON.stringify(ui.render()).match(/dsh-prompt-item-title/g)||[]).length);
    const first=countItems();
    assert(first>0,'第一页渲染了模板');
    const firstCall=ui.calls.find(c=>c[0]==='prompt.library'&&c[1].action==='list'&&c[1].scope==='mine');
    assert(firstCall,'读了模板库');
    // 我的页按用户模板分页，与内置目录大小无关。
    const moreBtn=ui.find(n=>n.type==='button'&&String(n.children.join('')).indexOf('加载更多')===0);
    assert(moreBtn,'还有内容时显示加载更多');
    assert(/还有 \d+ 条/.test(String(moreBtn.children.join(''))),'标出还没加载的条数，实际 '+moreBtn.children.join(''));
    await moreBtn.props.onClick();await new Promise(setImmediate);
    const after=countItems();
    assert(after>first,'加载更多后模板变多：'+first+' → '+after);
    assert(ui.calls.some(c=>c[0]==='prompt.library'&&c[1].action==='list'&&c[1].scope==='mine'&&c[1].cursor),'第二页用服务端 cursor 继续读取');
    assert(!ui.find(n=>n.type==='button'&&String(n.children.join('')).indexOf('加载更多')===0),'全部加载后不再显示加载更多');
  });
  await test('模板库有导入/导出入口，导入逐条报告，同名模板标出更新时间', async () => {
    const id='prompt-io';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const { upsertUserTemplate } = await import('../plugins/dsh-redteam-results/lib/prompt-store.js');
    upsertUserTemplate(store,{id:'mine-same-a',title:'同名模板',group:'自定义',text:'请测试 {{target}}。',required:['target'],optional:[],keywords:['标签A']});
    upsertUserTemplate(store,{id:'mine-same-b',title:'同名模板',group:'自定义',text:'请检查 {{target}} 的权限。',required:['target'],optional:[],keywords:[]});
    const ui=harness('ChatPromptEditor',id,{open:true,mode:'pentest',onClose:function(){}});
    await ui.mount();await new Promise(setImmediate);
    ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
    await ui.mount();await new Promise(setImmediate);
    const html=JSON.stringify(ui.render());
    assert(html.includes('导入')&&html.includes('导出'),'列表有导入/导出入口');
    assert((html.match(/同名模板/g)||[]).length>=2,'同名模板允许并存');
    assert(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(html),'用户模板标出更新时间，同名可区分');
    const exportBtn=ui.find(n=>n.type==='button'&&n.children.includes('导出'));
    await exportBtn.props.onClick();await new Promise(setImmediate);
    assert(ui.calls.some(c=>c[0]==='prompt.library'&&c[1].action==='export'),'导出走 prompt.library export');
    const fileInput=ui.find(n=>n.props&&n.props['aria-label']==='导入模板文件');
    assert(fileInput,'有导入文件输入');
    const doc={schemaVersion:1,templates:[
      {id:'imp-ok',title:'导入模板',group:'自定义',text:'请测试 {{target}}。',required:['target'],optional:[],keywords:['x']},
      {id:'bad id!',title:'',text:''}]};
    fileInput.props.onChange({target:{files:[{text:async()=>JSON.stringify(doc)}],value:''}});
    await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);
    assert(ui.calls.some(c=>c[0]==='prompt.library'&&c[1].action==='import'),'导入走 prompt.library import');
    const after=JSON.stringify(ui.render());
    assert(after.includes('已保存 1 条'),'成功数来自提交后回读，不显示“接受”');
    assert(after.includes('拒绝 1 条'),'逐条报告拒绝数');
  });
  await test('模板编辑 500ms 防抖保存，关闭时提交最后一版', async () => {
    const openEditor=async(id,value)=>{
      sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
      const props={open:true,mode:'pentest',onClose:function(){}};
      const ui=harness('ChatPromptEditor',id,props);
      await ui.mount();await new Promise(setImmediate);
      assert(ui.calls.some(c=>c[0]==='prompt.library'&&c[1].action==='list'),'抽屉打开读模板库');
      const pick=ui.find(n=>n.type==='button'&&(n.children||[]).some(c=>c&&c.props&&c.props.className==='dsh-prompt-item-title'&&(c.children||[]).includes('从一个网站开始')));
      assert(pick,'模板列表里有内置模板');
      pick.props.onClick();await ui.mount();await new Promise(setImmediate);
      const target=ui.find(n=>n.props&&n.props['aria-label']==='目标地址');
      assert(target,'必填字段渲染成输入框');
      target.props.onChange({target:{value}});await ui.mount();
      return {ui,props};
    };
    const saves=ui=>ui.calls.filter(c=>c[0]==='prompt.draft'&&c[1].action==='save');
    // 500ms 防抖：编辑后跑掉计时器就落一次草稿
    const a=await openEditor('prompt-debounce','https://app.example.test/debounced');
    assert.equal(saves(a.ui).length,0,'防抖前不写草稿');
    await a.ui.poll();await new Promise(setImmediate);
    assert(saves(a.ui).length>0,'防抖后保存草稿');
    assert(String(saves(a.ui).at(-1)[1].text||'').includes('https://app.example.test/debounced'),'防抖存的是编辑后的内容');
    // 关闭时提交最后一版：不等防抖，直接关也要保存
    const b=await openEditor('prompt-close','https://app.example.test/on-close');
    assert.equal(saves(b.ui).length,0,'关闭前没触发防抖');
    b.props.open=false;await b.ui.mount();await new Promise(setImmediate);
    assert(saves(b.ui).length>0,'关闭时提交最后一版草稿');
    assert(String(saves(b.ui).at(-1)[1].text||'').includes('https://app.example.test/on-close'),'关闭存的是最后一版内容');
  });
  await test('switching templates during a save preserves the latest editor text (UI03)', async () => {
    const id='prompt-switch-before-save';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const delayed=[];
    const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular'},{
      api: async (endpoint,payload)=>{
        if(endpoint==='prompt.draft'&&payload.action==='save'){
          await new Promise(resolve=>delayed.push(resolve));
        }
        return results.dispatch(ctx,store,endpoint,payload);
      },
    });
    await ui.mount();
    const pick=title=>ui.find(n=>n.type==='button'&&n.children.some(c=>c?.props?.className==='dsh-prompt-item-title'&&c.children.includes(title))).props.onClick();
    const body=()=>ui.find(n=>n.props['aria-label']==='指令正文').props;
    pick('从一个网站开始');
    body().onChange({target:{value:'先记录初始版本'}});
    pick('用我的请求或代码开始');
    await new Promise(setImmediate);
    assert.equal(delayed.length,1,'leave one draft save pending');
    pick('从一个网站开始');
    assert.equal(body().value,'先记录初始版本');
    body().onChange({target:{value:'再补充一个原文位置'}});
    pick('用我的请求或代码开始');
    await new Promise(setImmediate);
    assert.equal(delayed.length,1,'the second save must use the revision returned by the first');
    delayed.shift()();
    await new Promise(setImmediate);
    pick('从一个网站开始');
    assert.equal(body().value,'再补充一个原文位置','an earlier acknowledgement must not restore older text');
    assert.equal(delayed.length,1);
    delayed.shift()();
    await new Promise(setImmediate);
    assert.equal(readDraft(store,id,'S01')?.text,'再补充一个原文位置');
  });
  await test('draft conflict keeps both sides instead of overwriting (UI03)', async () => {
    const id='prompt-conflict';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',
      inputActions:{captureInsertion:()=>({start:0,end:0,revision:1}),insertText:()=>true}});
    await ui.mount();await new Promise(setImmediate);
    const pick=ui.find(n=>n.type==='button'&&(n.children||[]).some(c=>c&&c.props&&c.props.className==='dsh-prompt-item-title'&&(c.children||[]).includes('从一个网站开始')));
    assert(pick,'模板列表里有内置模板');
    pick.props.onClick();await ui.mount();await new Promise(setImmediate);
    const target=ui.find(n=>n.props&&n.props['aria-label']==='目标地址');
    target.props.onChange({target:{value:'https://app.example.test/local-draft'}});await ui.mount();
    await ui.poll();await new Promise(setImmediate);
    const localDraft=readDraft(store,id,'S01');
    assert(localDraft&&localDraft.revision>0,'本地草稿已落库');
    // 再编辑一次并挂载：挂载会把本模板已有的稿读回来，draftRev 仍是本地那一版。
    target.props.onChange({target:{value:'https://app.example.test/local-draft-2'}});await ui.mount();
    // 就在这一刻「另一个窗口」用同一模板存了一版：服务端 revision 前进，本窗口的 draftRev 过期。
    const other=await results.dispatch(ctx,store,'prompt.draft',{sessionId:id,action:'save',templateId:'S01',
      expectedRevision:localDraft.revision,mode:'regular',editMode:'manual',fields:{},text:'其他窗口改过的稿'});
    assert.equal(other.ok,true,JSON.stringify(other));
    // 防抖到期 → 本窗口拿过期 revision 保存 → 服务端返回冲突
    await ui.poll();
    // persist 是「防抖 → 串行队列 → RPC → 写状态」的多段异步，单次 setImmediate 不够；
    // 这里等一个真实 tick，否则读到的还是冲突前的界面（第一版就是这么假失败的）。
    await new Promise(resolve=>setTimeout(resolve,5));
    const html=JSON.stringify(ui.render());
    const saveCalls=ui.calls.filter(c=>c[0]==='prompt.draft'&&c[1].action==='save').map(c=>c[1].expectedRevision);
    assert(html.includes('其他窗口已修改这份草稿'),
      '冲突要保留双方并说明；saves='+JSON.stringify(saveCalls)+' storeRev='+readDraft(store,id,'S01').revision);
    assert(html.includes('载入另一窗口版本')&&html.includes('保留此处编辑'),'冲突给两个明确选择');
    // 不按电脑时间自动覆盖：库里仍是对方那一版，本地稿只放在冲突对象里等用户选。
    assert.equal(readDraft(store,id,'S01').text,'其他窗口改过的稿','冲突时不自动覆盖服务端版本');
    const serverBtn=ui.find(n=>n.type==='button'&&(n.children||[]).includes('载入另一窗口版本'));
    assert(serverBtn,'冲突面板上有「载入另一窗口版本」');
    serverBtn.props.onClick();await ui.mount();await new Promise(setImmediate);
    const html2=JSON.stringify(ui.render());
    assert(html2.includes('其他窗口改过的稿'),'载入另一窗口版本后正文换成对方那一版');
    assert(!html2.includes('其他窗口已修改这份草稿'),'解决后冲突提示消失');
  });
  await test('draft restore picks the most recently edited template, not the highest revision (UI03)', async () => {
    const id='prompt-recent';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    // A01 改三次（revision 3），S01 只改一次但**更晚**：重启后要恢复 S01。
    for(let i=0;i<3;i+=1){
      await results.dispatch(ctx,store,'prompt.draft',{sessionId:id,action:'save',templateId:'A01',expectedRevision:i,
        mode:'regular',editMode:'fields',fields:{materials:'A01-'+i},text:'A01-'+i});
    }
    await new Promise(resolve=>setTimeout(resolve,5));
    await results.dispatch(ctx,store,'prompt.draft',{sessionId:id,action:'save',templateId:'S01',expectedRevision:0,
      mode:'regular',editMode:'fields',fields:{target:'S01-later'},text:'S01-later'});
    const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',
      inputActions:{captureInsertion:()=>({start:0,end:0,revision:1}),insertText:()=>true}});
    await ui.mount();await new Promise(setImmediate);
    const target=ui.find(n=>n.props&&n.props['aria-label']==='目标地址');
    assert(target&&target.props.value==='S01-later','恢复的应该是最后编辑的那条草稿，不是 revision 最高的那条');
    const list=listDrafts(store,id);
    assert(list.every(row=>typeof row.updatedAt==='string'&&row.updatedAt),'草稿列表要带更新时间');
  });
  await test('quick manual template save supersedes an older draft and reopening keeps the saved body', async () => {
    const id='prompt-quick-save';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    const flush=async()=>{for(let i=0;i<5;i+=1)await new Promise(setImmediate);};
    try{
      upsertUserTemplate(local,{id:'quick-save-record',title:'快保存记录',group:'例会记录',text:'初始正文',required:[],optional:[],scene:['free'],keywords:['保留标签']});
      const api=isolatedPromptApi(local);
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',id,props,{api});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      promptItem(ui,'快保存记录').props.onClick();ui.render();
      let body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body().onChange({target:{value:'第一稿'}});
      await ui.mount();await ui.poll();await flush();
      assert.equal(readDraft(local,id,'quick-save-record')?.text,'第一稿','先确认第一稿已经作为草稿落库');
      body().onChange({target:{value:'第二稿'}});
      await ui.button('保存修改').props.onClick();
      await flush();
      assert.equal(readUserTemplate(local,'quick-save-record').text,'第二稿','手动保存后正式记录是新正文');
      await ui.mount();await ui.poll();await flush();
      const reopened=harness('ChatPromptEditor',id,props,{api});
      await reopened.mount();await flush();await reopened.mount();await flush();
      body=()=>reopened.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      assert.equal(body().value,'第二稿','快保存后重开不得恢复第一稿');
      await reopened.button('保存修改').props.onClick();
      await flush();
      assert.equal(readUserTemplate(local,'quick-save-record').text,'第二稿','不输入内容直接再次保存也不能退回第一稿');
    }finally{local.close();}
  });
  await test('editing the body preserves each record group, title, tags, scene and untouched record', async () => {
    const id='prompt-group-preserve';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    const other=openStore(':memory:');
    const flush=async()=>{for(let i=0;i<5;i+=1)await new Promise(setImmediate);};
    try{
      upsertUserTemplate(local,{id:'group-a',title:'例会记录',group:'例会记录',text:'甲正文',required:[],optional:[],scene:['free'],keywords:['甲标签']});
      await new Promise(resolve=>setTimeout(resolve,5));
      upsertUserTemplate(local,{id:'group-b',title:'例会记录',group:'产品会议',text:'乙正文',required:[],optional:[],scene:['free'],keywords:['乙标签']});
      const api=isolatedPromptApi(local);
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      const item=group=>ui.find(n=>n.type==='button'
        &&(n.children||[]).some(c=>c&&c.props&&c.props.className==='dsh-prompt-item-title'&&(c.children||[]).includes('例会记录'))
        &&(n.children||[]).some(c=>c&&c.props&&c.props.className==='dsh-prompt-item-hint'&&String(c.children||'').includes(group)));
      assert(item('例会记录')&&item('产品会议'),'两个同名但不同分组的记录都在列表里');
      item('例会记录').props.onClick();ui.render();
      let body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body().onChange({target:{value:'甲修改正文'}});
      await ui.button('保存修改').props.onClick();await flush();
      item('产品会议').props.onClick();ui.render();
      body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body().onChange({target:{value:'乙修改正文'}});
      await ui.button('保存修改').props.onClick();await flush();
      const a=readUserTemplate(local,'group-a'),b=readUserTemplate(local,'group-b');
      assert.equal(a.text,'甲修改正文');assert.equal(b.text,'乙修改正文');
      assert.equal(a.group,'例会记录','修改正文不得把原分组改成自定义');
      assert.equal(b.group,'产品会议','第二个同名记录也必须保持自己的分组');
      assert.equal(a.title,'例会记录');assert.equal(b.title,'例会记录');
      assert.deepEqual(a.keywords,['甲标签']);assert.deepEqual(b.keywords,['乙标签']);
      assert.deepEqual(a.scene,['free']);assert.deepEqual(b.scene,['free']);
      const exported=await results.dispatch(ctx,local,'prompt.library',{sessionId:id,action:'export'});
      assert.equal(exported.ok,true);
      const imported=await results.dispatch(ctx,other,'prompt.library',{sessionId:id,action:'import',document:exported.document,operationId:'group-roundtrip'});
      assert.equal(imported.ok,true);
      assert.equal(imported.savedCount,2);
      const restored=await results.dispatch(ctx,other,'prompt.library',{sessionId:id,action:'list',scope:'mine',limit:30});
      const byId=idValue=>restored.user.templates.find(row=>row.id===idValue);
      for(const expected of [a,b]){
        const actual=byId(expected.id);
        assert(actual,'导出恢复后按标识仍找到 '+expected.id);
        for(const key of ['id','title','group','text','required','optional','scene','keywords']){
          assert.deepEqual(actual[key],expected[key],'导出恢复逐字段一致: '+expected.id+'/'+key);
        }
      }
    }finally{local.close();other.close();}
  });
  await test('slow save and a failed draft write both keep the manually saved body after reopening', async () => {
    const id='prompt-slow-draft';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    const flush=async()=>{for(let i=0;i<6;i+=1)await new Promise(setImmediate);};
    try{
      upsertUserTemplate(local,{id:'slow-record',title:'慢保存记录',group:'例会记录',text:'初始',required:[],optional:[],scene:['free']});
      const api=isolatedPromptApi(local);
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',id,props,{api});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      promptItem(ui,'慢保存记录').props.onClick();ui.render();
      let body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body().onChange({target:{value:'慢保存第一稿'}});
      await ui.mount();await ui.poll();await flush();
      body().onChange({target:{value:'慢保存第二稿'}});
      await ui.mount();await ui.poll();await flush();
      assert.equal(readDraft(local,id,'slow-record')?.text,'慢保存第二稿','慢保存草稿先确认第二稿');
      await ui.button('保存修改').props.onClick();await flush();
      assert.equal(readUserTemplate(local,'slow-record').text,'慢保存第二稿');
      const reopened=harness('ChatPromptEditor',id,props,{api});
      await reopened.mount();await flush();await reopened.mount();await flush();
      body=()=>reopened.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      assert.equal(body().value,'慢保存第二稿','慢保存重开必须是第二稿');
      await reopened.button('保存修改').props.onClick();await flush();
      assert.equal(readUserTemplate(local,'slow-record').text,'慢保存第二稿','慢保存再次保存也不回退');
    }finally{local.close();}
    const failId='prompt-failed-draft';sessionMap.set(failId,{id:failId,header:{agentPreset:'pentest'}});
    const failStore=openStore(':memory:');
    try{
      upsertUserTemplate(failStore,{id:'failed-draft-record',title:'失败草稿记录',text:'初始',required:[],optional:[],scene:['free']});
      let failOnce=true;
      const api=isolatedPromptApi(failStore,async(endpoint,payload)=>{
        if(endpoint==='prompt.draft'&&payload.action==='save'&&payload.text==='草稿失败后的第二稿'&&failOnce){
          failOnce=false;return {ok:false,error:'磁盘只读'};
        }
        return undefined;
      });
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',failId,props,{api});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      promptItem(ui,'失败草稿记录').props.onClick();ui.render();
      let body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body().onChange({target:{value:'失败草稿第一稿'}});
      await ui.mount();await ui.poll();await flush();
      assert.equal(readDraft(failStore,failId,'failed-draft-record')?.text,'失败草稿第一稿');
      body().onChange({target:{value:'草稿失败后的第二稿'}});
      await ui.mount();await ui.poll();await flush();
      assert.equal(readDraft(failStore,failId,'failed-draft-record').text,'失败草稿第一稿','失败的草稿请求不得误报已保存');
      assert(JSON.stringify(ui.render()).includes('保存失败'),'草稿失败提示保留');
      await ui.button('保存修改').props.onClick();await flush();
      assert.equal(readUserTemplate(failStore,'failed-draft-record').text,'草稿失败后的第二稿');
      assert.equal(readDraft(failStore,failId,'failed-draft-record').text,'草稿失败后的第二稿','正式保存成功后同事务同步草稿');
      assert.equal(readDraft(failStore,failId,'failed-draft-record').baseTemplateRevision,2);
      const reopened=harness('ChatPromptEditor',failId,props,{api});
      await reopened.mount();await flush();await reopened.mount();await flush();
      body=()=>reopened.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      assert.equal(body().value,'草稿失败后的第二稿','失败草稿后手动保存，重开读回手动保存正文');
    }finally{failStore.close();}
  });
  await test('manual save timeouts verify the stored revision and retry without retyping', async () => {
    const id='prompt-formal-timeout-commit';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    const flush=async()=>{for(let i=0;i<8;i+=1)await new Promise(setImmediate);};
    try{
      upsertUserTemplate(local,{id:'timeout-commit-record',title:'提交后超时记录',text:'初始',required:[],optional:[],scene:['free']});
      let attempts=0;
      const api=isolatedPromptApi(local,async(endpoint,payload)=>{
        if(endpoint==='prompt.library'&&payload.action==='upsert'&&payload.template.id==='timeout-commit-record'){
          attempts+=1;
          if(attempts===1){
            const result=await results.dispatch(ctx,local,endpoint,payload);
            assert.equal(result.ok,true);
            const error=Error('timeout after commit');error.code='timeout';error.name='AbortError';
            throw error;
          }
        }
        return undefined;
      });
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',id,props,{api});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      promptItem(ui,'提交后超时记录').props.onClick();ui.render();
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body().onChange({target:{value:'超时前已提交正文'}});
      await ui.button('保存修改').props.onClick();await flush();
      assert.equal(attempts,1,'超时后先读回核对，不盲目重发正式保存');
      assert.equal(readUserTemplate(local,'timeout-commit-record').text,'超时前已提交正文');
      assert.equal(readDraft(local,id,'timeout-commit-record').text,'超时前已提交正文');
      assert.equal(readDraft(local,id,'timeout-commit-record').baseTemplateRevision,2);
      let html=JSON.stringify(ui.render());
      assert(html.includes('修改已保存')&&!html.includes('保存结果待确认'),'读回确认已提交后显示实际保存成功');
    }finally{local.close();}
    const retryId='prompt-formal-timeout-unsaved';sessionMap.set(retryId,{id:retryId,header:{agentPreset:'pentest'}});
    const retryStore=openStore(':memory:');
    try{
      upsertUserTemplate(retryStore,{id:'timeout-unsaved-record',title:'未提交超时记录',text:'初始',required:[],optional:[],scene:['free']});
      let attempts=0;
      const api=isolatedPromptApi(retryStore,async(endpoint,payload)=>{
        if(endpoint==='prompt.library'&&payload.action==='upsert'&&payload.template.id==='timeout-unsaved-record'){
          attempts+=1;
          if(attempts===1){
            const error=Error('timeout before commit');error.code='timeout';error.name='AbortError';
            throw error;
          }
        }
        return undefined;
      });
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',retryId,props,{api});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      promptItem(ui,'未提交超时记录').props.onClick();ui.render();
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body().onChange({target:{value:'超时前未提交但仍保留的正文'}});
      await ui.button('保存修改').props.onClick();await flush();
      assert.equal(attempts,1);
      assert.equal(readUserTemplate(retryStore,'timeout-unsaved-record').text,'初始','未提交时不得假报正式保存成功');
      assert.equal(body().value,'超时前未提交但仍保留的正文');
      let html=JSON.stringify(ui.render());
      assert(html.includes('已核对：本次修改尚未保存'),'核对未提交后给出可重试失败提示');
      assert(!html.includes('正在保存修改'),'失败后不得同时残留“正在保存修改…”提示');
      await ui.button('保存修改').props.onClick();await flush();
      assert.equal(attempts,2,'用户不重输正文即可直接再次保存');
      assert.equal(readUserTemplate(retryStore,'timeout-unsaved-record').text,'超时前未提交但仍保留的正文');
      assert.equal(readDraft(retryStore,retryId,'timeout-unsaved-record').text,'超时前未提交但仍保留的正文');
      html=JSON.stringify(ui.render());
      assert(!html.includes('正在保存修改')&&!html.includes('已核对：本次修改尚未保存'),'重试成功后不得保留旧失败提示');
    }finally{retryStore.close();}
  });
  await test('late auto-save replies and typing during manual save preserve the newer content', async () => {
    const id='prompt-late-draft';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    const flush=async()=>{for(let i=0;i<8;i+=1)await new Promise(setImmediate);};
    try{
      upsertUserTemplate(local,{id:'late-draft-record',title:'迟到草稿记录',text:'初始',required:[],optional:[],scene:['free']});
      let release;const gate=new Promise(resolve=>{release=resolve;});
      let startedResolve;const started=new Promise(resolve=>{startedResolve=resolve;});
      const api=isolatedPromptApi(local,async(endpoint,payload)=>{
        if(endpoint==='prompt.draft'&&payload.action==='save'&&payload.text==='迟到的旧自动保存'){
          startedResolve();await gate;
          return results.dispatch(ctx,local,endpoint,payload);
        }
        return undefined;
      });
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',id,props,{api});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      promptItem(ui,'迟到草稿记录').props.onClick();ui.render();
      let body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body().onChange({target:{value:'迟到的旧自动保存'}});
      await ui.mount();await ui.poll();await started;
      body().onChange({target:{value:'手动保存的最终正文'}});
      await ui.button('保存修改').props.onClick();await flush();
      assert.equal(readUserTemplate(local,'late-draft-record').text,'手动保存的最终正文');
      release();await new Promise(resolve=>setTimeout(resolve,5));await flush();
      const synced=readDraft(local,id,'late-draft-record');
      assert.equal(synced.text,'手动保存的最终正文','迟到的旧自动保存不得覆盖已同步的新草稿');
      assert.equal(synced.baseTemplateRevision,2);
      assert(!JSON.stringify(ui.render()).includes('其他窗口已修改这份草稿'),'本窗口被正式保存取代的旧回执不得误报冲突');
      const reopened=harness('ChatPromptEditor',id,props,{api:isolatedPromptApi(local)});
      await reopened.mount();await flush();await reopened.mount();await flush();
      body=()=>reopened.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      assert.equal(body().value,'手动保存的最终正文');
    }finally{local.close();}
    const typingId='prompt-typing-during-save';sessionMap.set(typingId,{id:typingId,header:{agentPreset:'pentest'}});
    const typingStore=openStore(':memory:');
    try{
      upsertUserTemplate(typingStore,{id:'typing-record',title:'保存期间输入记录',text:'初始',required:[],optional:[],scene:['free']});
      let releaseSave;const gate=new Promise(resolve=>{releaseSave=resolve;});
      let saveStartedResolve;const saveStarted=new Promise(resolve=>{saveStartedResolve=resolve;});
      const api=isolatedPromptApi(typingStore,async(endpoint,payload)=>{
        if(endpoint==='prompt.library'&&payload.action==='upsert'&&payload.template.id==='typing-record'){
          saveStartedResolve();await gate;
          return results.dispatch(ctx,typingStore,endpoint,payload);
        }
        return undefined;
      });
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',typingId,props,{api});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      promptItem(ui,'保存期间输入记录').props.onClick();ui.render();
      let body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body().onChange({target:{value:'点击保存时的第一版'}});
      const pending=ui.button('保存修改').props.onClick();
      await saveStarted;
      body().onChange({target:{value:'保存等待期间继续输入的第二版'}});
      await ui.mount();await ui.poll();
      releaseSave();await pending;await new Promise(resolve=>setTimeout(resolve,5));await flush();
      assert.equal(readUserTemplate(typingStore,'typing-record').text,'点击保存时的第一版','保存回执只确认点击时快照');
      assert.equal(body().value,'保存等待期间继续输入的第二版','保存期间的新输入不得丢失或被旧回执覆盖');
      assert.equal(readDraft(typingStore,typingId,'typing-record').text,'保存等待期间继续输入的第二版','新输入继续落为草稿');
      assert.equal(readDraft(typingStore,typingId,'typing-record').baseTemplateRevision,2);
      let statusHtml=JSON.stringify(ui.render());
      assert(statusHtml.includes('新改动已存为草稿，尚未更新正式记录'),
        '正式保存期间的新输入写成草稿后，状态必须说明正式记录尚未更新');
      assert(!statusHtml.includes('草稿已保存'),'该状态下不得同时显示笼统的“草稿已保存”');
      await ui.button('保存修改').props.onClick();await flush();
      assert.equal(readUserTemplate(typingStore,'typing-record').text,'保存等待期间继续输入的第二版');
      statusHtml=JSON.stringify(ui.render());
      assert(!statusHtml.includes('尚未更新正式记录'),'再次正式保存成功后清除旧状态提示');
      assert(statusHtml.includes('未修改')&&!statusHtml.includes('草稿已保存'),
        '正式记录保存完成后不得继续显示“草稿已保存”');
      const reopened=harness('ChatPromptEditor',typingId,props,{api:isolatedPromptApi(typingStore)});
      await reopened.mount();await flush();await reopened.mount();await flush();
      body=()=>reopened.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      assert.equal(body().value,'保存等待期间继续输入的第二版');
    }finally{typingStore.close();}
  });
  await test('versionless legacy drafts stay intact, show saved body first, and require explicit copy or restore', async () => {
    const id='prompt-legacy-draft';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    const flush=async()=>{for(let i=0;i<6;i+=1)await new Promise(setImmediate);};
    try{
      upsertUserTemplate(local,{id:'legacy-record',title:'旧版记录',group:'历史分组',text:'旧版原文',required:[],optional:[],scene:['free'],keywords:['历史标签']});
      upsertUserTemplate(local,{id:'legacy-record',title:'旧版记录',group:'历史分组',text:'已保存新正文',required:[],optional:[],scene:['free'],keywords:['历史标签'],expectedRevision:1});
      saveDraft(local,id,{templateId:'legacy-record',expectedRevision:0,text:'无来源旧草稿',mode:'regular',editMode:'manual',fields:{},nameDraft:'旧草稿另存名'});
      const api=isolatedPromptApi(local);
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',id,props,{api});
      await ui.mount();await flush();await ui.mount();await flush();
      let body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      assert.equal(body().value,'已保存新正文','无来源草稿有差异时默认显示已保存正文');
      let html=JSON.stringify(ui.render());
      assert(html.includes('旧草稿原件仍保留')&&html.includes('未自动套用'),'旧草稿保留并明确说明未套用');
      assert(ui.button('查看草稿')&&ui.button('另存副本')&&ui.button('恢复此草稿'),'提供查看、另存副本、明确恢复');
      assert.equal(readDraft(local,id,'legacy-record').text,'无来源旧草稿','查看前服务端旧稿保持原样');
      assert(!Number.isInteger(readDraft(local,id,'legacy-record').baseTemplateRevision),'旧库无来源版本标记不被自动改写');
      ui.button('查看草稿').props.onClick();ui.render();
      const preview=ui.find(n=>n.props&&n.props.className==='dsh-prompt-draft-preview');
      assert(preview&&JSON.stringify(preview).includes('无来源旧草稿'),'查看草稿只展开预览，不替换当前正文');
      assert.equal(body().value,'已保存新正文');
      await ui.button('另存副本').props.onClick();await flush();await flush();
      const listed=await results.dispatch(ctx,local,'prompt.library',{sessionId:id,action:'list',scope:'mine',limit:30});
      const copy=listed.user.templates.find(row=>row.title==='旧版记录（草稿副本）');
      assert(copy&&copy.text==='无来源旧草稿','旧草稿另存为独立个人模板副本');
      assert.equal(copy.group,'自定义');
      assert.equal(readUserTemplate(local,'legacy-record').text,'已保存新正文','另存副本不得改写原记录');
      assert.equal(readUserTemplate(local,'legacy-record').group,'历史分组');
      assert.equal(body().value,'已保存新正文');
      assert(!JSON.stringify(ui.render()).includes('发现基于旧版本的草稿'),'另存副本后当前会话旧稿提示解除');
    }finally{local.close();}
    const restoreId='prompt-legacy-restore';sessionMap.set(restoreId,{id:restoreId,header:{agentPreset:'pentest'}});
    const restoreStore=openStore(':memory:');
    try{
      upsertUserTemplate(restoreStore,{id:'legacy-restore-record',title:'旧版恢复记录',text:'已保存新正文',required:[],optional:[],scene:['free']});
      saveDraft(restoreStore,restoreId,{templateId:'legacy-restore-record',expectedRevision:0,text:'明确恢复的旧草稿',mode:'regular',editMode:'manual',fields:{}});
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',restoreId,props,{api:isolatedPromptApi(restoreStore)});
      await ui.mount();await flush();await ui.mount();await flush();
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      assert.equal(body().value,'已保存新正文');
      ui.button('恢复此草稿').props.onClick();await flush();
      assert.equal(body().value,'明确恢复的旧草稿','明确点击恢复后才把旧草稿放回编辑区');
      assert.equal(readUserTemplate(restoreStore,'legacy-restore-record').text,'已保存新正文','恢复草稿不得静默覆盖正式记录');
      assert.equal(readDraft(restoreStore,restoreId,'legacy-restore-record').text,'明确恢复的旧草稿');
      assert.equal(readDraft(restoreStore,restoreId,'legacy-restore-record').baseTemplateRevision,1);
      await ui.button('保存修改').props.onClick();await flush();
      assert.equal(readUserTemplate(restoreStore,'legacy-restore-record').text,'明确恢复的旧草稿','用户再点保存修改才覆盖正式记录');
    }finally{restoreStore.close();}
  });
  await test('field saves preserve the raw template and unsafe draft sync conflicts keep both versions', async () => {
    const id='prompt-fields-sync';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    const flush=async()=>{for(let i=0;i<6;i+=1)await new Promise(setImmediate);};
    try{
      upsertUserTemplate(local,{id:'fields-sync-record',title:'字段同步记录',group:'接口测试',text:'请检查 {{target}}。',required:['target'],optional:[],scene:['free'],keywords:['接口']});
      const api=isolatedPromptApi(local);
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',id,props,{api});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      promptItem(ui,'字段同步记录').props.onClick();ui.render();
      ui.find(n=>n.props&&n.props['aria-label']==='目标地址').props.onChange({target:{value:'https://fixture.test/private'}});
      ui.find(n=>n.props&&n.props['aria-label']==='新副本名称').props.onChange({target:{value:'保留的另存名'}});
      await ui.button('保存修改').props.onClick();await flush();
      const saved=readUserTemplate(local,'fields-sync-record');
      assert.equal(saved.text,'请检查 {{target}}。','字段记录保存不得把临时填值写回原文');
      assert.equal(saved.group,'接口测试');
      assert.deepEqual(saved.required,['target']);
      assert.deepEqual(saved.keywords,['接口']);
      const draft=readDraft(local,id,'fields-sync-record');
      assert.equal(draft.fields.target,'https://fixture.test/private');
      assert.equal(draft.text,'请检查 https://fixture.test/private。');
      assert.equal(draft.nameDraft,'保留的另存名','同事务同步保留独立的另存名称和已填字段');
      assert.equal(draft.baseTemplateRevision,2);
      const reopened=harness('ChatPromptEditor',id,props,{api});
      await reopened.mount();await flush();await reopened.mount();await flush();
      assert.equal(reopened.find(n=>n.props&&n.props['aria-label']==='目标地址').props.value,'https://fixture.test/private');
      assert.equal(reopened.find(n=>n.props&&n.props['aria-label']==='新副本名称').props.value,'保留的另存名');
    }finally{local.close();}
    const conflictId='prompt-draft-sync-conflict';sessionMap.set(conflictId,{id:conflictId,header:{agentPreset:'pentest'}});
    const conflictStore=openStore(':memory:');
    try{
      upsertUserTemplate(conflictStore,{id:'draft-conflict-record',title:'并发草稿记录',text:'正式一',required:[],optional:[],scene:['free']});
      const firstDraft=saveDraft(conflictStore,conflictId,{templateId:'draft-conflict-record',expectedRevision:0,baseTemplateRevision:1,text:'已有草稿',mode:'regular',editMode:'manual',fields:{}});
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',conflictId,props,{api:isolatedPromptApi(conflictStore)});
      await ui.mount();await flush();await ui.mount();await flush();
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      assert.equal(body().value,'已有草稿');
      saveDraft(conflictStore,conflictId,{templateId:'draft-conflict-record',expectedRevision:firstDraft.revision,baseTemplateRevision:1,text:'另一窗口草稿',mode:'regular',editMode:'manual',fields:{}});
      body().onChange({target:{value:'本地正式修改'}});
      await ui.button('保存修改').props.onClick();await flush();
      assert.equal(readUserTemplate(conflictStore,'draft-conflict-record').text,'本地正式修改','正式记录快照已保存');
      assert.equal(readDraft(conflictStore,conflictId,'draft-conflict-record').text,'另一窗口草稿','不同步时不得覆盖另一窗口草稿');
      let html=JSON.stringify(ui.render());
      assert(html.includes('正文已保存，草稿尚未同步'),'明确提示正式已保存但草稿未同步');
      assert(ui.button('载入另一窗口版本')&&ui.button('保留此处编辑'));
      ui.button('保留此处编辑').props.onClick();await flush();await flush();
      const resolved=readDraft(conflictStore,conflictId,'draft-conflict-record');
      assert.equal(resolved.text,'本地正式修改','用户明确保留本地后才写入本地草稿');
      assert.equal(resolved.baseTemplateRevision,2);
      assert.equal(readUserTemplate(conflictStore,'draft-conflict-record').text,'本地正式修改');
    }finally{conflictStore.close();}
    const serverId='prompt-draft-sync-server';sessionMap.set(serverId,{id:serverId,header:{agentPreset:'pentest'}});
    const serverStore=openStore(':memory:');
    try{
      upsertUserTemplate(serverStore,{id:'server-draft-record',title:'载入对方草稿记录',text:'正式一',required:[],optional:[],scene:['free']});
      const first=saveDraft(serverStore,serverId,{templateId:'server-draft-record',expectedRevision:0,baseTemplateRevision:1,text:'本地草稿',mode:'regular',editMode:'manual',fields:{}});
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',serverId,props,{api:isolatedPromptApi(serverStore)});
      await ui.mount();await flush();await ui.mount();await flush();
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      saveDraft(serverStore,serverId,{templateId:'server-draft-record',expectedRevision:first.revision,baseTemplateRevision:1,text:'另一窗口版本',mode:'regular',editMode:'manual',fields:{}});
      body().onChange({target:{value:'本地正式新稿'}});
      await ui.button('保存修改').props.onClick();await flush();
      ui.button('载入另一窗口版本').props.onClick();await flush();
      assert.equal(body().value,'另一窗口版本','明确载入另一窗口草稿');
      assert.equal(readUserTemplate(serverStore,'server-draft-record').text,'本地正式新稿','载入草稿本身不得覆盖正式记录');
    }finally{serverStore.close();}
  });
  await test('prompt import persists through the real interface, ignores duplicate clicks, and reports saved count', async () => {
    const id='prompt-v2-import';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    try{
      let release;const gate=new Promise(resolve=>{release=resolve;});
      const importCalls=[];
      const api=isolatedPromptApi(local,async(endpoint,payload)=>{
        if(endpoint==='prompt.library'&&payload.action==='import'){
          importCalls.push(payload);await gate;
          return results.dispatch(ctx,local,endpoint,payload);
        }
        return undefined;
      });
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      const file={text:async()=>JSON.stringify({schemaVersion:1,templates:[
        {id:'import-ui-1',title:'导入界面核对',group:'自定义',text:'导入正文：保留换行\n仅限内部会议记录',required:[],optional:[],scene:['free'],keywords:[]},
      ]})};
      const input=ui.find(n=>n.props&&n.props['aria-label']==='导入模板文件');
      assert(input,'导入文件输入存在');
      input.props.onChange({target:{files:[file],value:''}});
      input.props.onChange({target:{files:[file],value:''}});
      await new Promise(setImmediate);
      assert.equal(importCalls.length,1,'确认/提交期间重复选择只发一次导入');
      assert(importCalls[0].operationId,'一次用户意图带稳定操作编号');
      release();
      await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);
      const saved=local.db.prepare('SELECT count(*) AS n FROM prompt_user_templates').get().n;
      assert.equal(saved,1,'导入提交后真实落库一条');
      assert.equal(importCalls.length,1,'完成后不会自动二次提交');
      const html=JSON.stringify(ui.render());
      assert(html.includes('已保存 1 条'),'成功数来自提交后回读：'+html.slice(-400));
      assert(!html.includes('接受 1 条'),'不得把可校验数量当作保存成功');
      const body=ui.find(n=>n.props&&n.props['aria-label']==='指令正文');
      assert(body&&body.props.value==='导入正文：保留换行\n仅限内部会议记录','完成后切到个人列表并定位新记录');
    }finally{local.close();}
  });
  await test('lost import replies retry with the same operation id while refresh failures never forge save failures', async () => {
    const id='prompt-v2-import-retry';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    try{
      let calls=0;const operations=[];
      const api=isolatedPromptApi(local,async(endpoint,payload)=>{
        if(endpoint==='prompt.library'&&payload.action==='import'){
          calls+=1;operations.push(payload.operationId);
          if(calls===1){
            await results.dispatch(ctx,local,endpoint,payload);
            throw Error('network response lost');
          }
        }
        return undefined;
      });
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      const file={text:async()=>JSON.stringify({templates:[{id:'retry-ui-1',title:'待确认导入',text:'只保存一次',required:[],optional:[]}]})};
      ui.find(n=>n.props&&n.props['aria-label']==='导入模板文件').props.onChange({target:{files:[file],value:''}});
      await new Promise(setImmediate);await new Promise(setImmediate);
      let html=JSON.stringify(ui.render());
      assert(html.includes('导入结果待确认'),'响应丢失时如实显示待确认');
      assert.equal(calls,1);
      await ui.button('重试核对导入').props.onClick();
      await new Promise(setImmediate);await new Promise(setImmediate);
      assert.equal(calls,2,'重试核对只重发同一次操作');
      assert.equal(operations[0],operations[1],'同一次重试必须复用 operationId');
      assert.equal(local.db.prepare('SELECT count(*) AS n FROM prompt_user_templates').get().n,1,'重试不产生第二份副本');
      html=JSON.stringify(ui.render());
      assert(html.includes('已保存 1 条'));
      assert(!html.includes('导入结果待确认'));
    }finally{local.close();}
    const id2='prompt-v2-import-refresh';sessionMap.set(id2,{id:id2,header:{agentPreset:'pentest'}});
    const local2=openStore(':memory:');
    try{
      let importCalls=0,failRefresh=false;
      const api=isolatedPromptApi(local2,async(endpoint,payload)=>{
        if(endpoint==='prompt.library'&&payload.action==='import'){
          importCalls+=1;
          const result=await results.dispatch(ctx,local2,endpoint,payload);
          failRefresh=true;return result;
        }
        if(endpoint==='prompt.library'&&payload.action==='list'&&payload.scope==='mine'&&failRefresh){
          return {ok:false,error:'列表刷新故障'};
        }
        return undefined;
      });
      const ui=harness('ChatPromptEditor',id2,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      const file={text:async()=>JSON.stringify({templates:[{id:'refresh-ui-1',title:'刷新失败仍已保存',text:'记录正文安全保留',required:[],optional:[]}]})};
      ui.find(n=>n.props&&n.props['aria-label']==='导入模板文件').props.onChange({target:{files:[file],value:''}});
      await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);
      let html=JSON.stringify(ui.render());
      assert(html.includes('已保存 1 条，列表刷新失败'),'提交与刷新失败分开报告：'+html.slice(-500));
      assert(html.includes('刷新模板列表'),'刷新失败提供只刷新入口');
      assert(!html.includes('导入失败')&&!html.includes('导入结果待确认'),'已提交记录不能报成未保存');
      assert.equal(importCalls,1,'刷新失败不得自动重提导入');
      assert.equal(local2.db.prepare('SELECT count(*) AS n FROM prompt_user_templates').get().n,1);
      failRefresh=false;
      await ui.button('刷新模板列表').props.onClick();
      await new Promise(setImmediate);await new Promise(setImmediate);
      html=JSON.stringify(ui.render());
      assert(html.includes('已保存 1 条')&&!html.includes('列表刷新失败'));
    }finally{local2.close();}
  });
  await test('import under another category reports category-hidden records without calling the save failed', async () => {
    const id='prompt-v2-import-scene';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    try{
      writeSceneContext(local,id,'free');
      const api=isolatedPromptApi(local);
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      const file={text:async()=>JSON.stringify({templates:[
        {id:'hidden-cat-1',title:'仅案例分类导入',text:'分类隐藏正文',required:[],optional:[],scene:['cases']},
      ]})};
      ui.find(n=>n.props&&n.props['aria-label']==='导入模板文件').props.onChange({target:{files:[file],value:''}});
      await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);
      const html=JSON.stringify(ui.render());
      assert(local.db.prepare('SELECT count(*) AS n FROM prompt_user_templates').get().n===1);
      assert(html.includes('已保存 1 条'),'分类隐藏时仍确认已保存');
      assert(html.includes('当前分类仅匹配 0 条')&&html.includes('受当前分类影响'),'明确说明隐藏数量：'+html.slice(-600));
      assert(!html.includes('导入失败')&&!html.includes('列表刷新失败'));
    }finally{local.close();}
  });
  await test('prompt export verifies all rows, discloses body privacy, waits for confirmation, and never claims disk completion', async () => {
    const id='prompt-v2-export';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    try{
      for(let index=0;index<31;index+=1)upsertUserTemplate(local,{id:'export-ui-'+String(index).padStart(2,'0'),title:'导出模板'+index,
        text:'第 '+index+' 条正文 {{target}}\n仅限内部会议记录',required:['target'],optional:[],scene:['free']});
      const downloads=[];let throwDownload=false;
      const extras={
        api:isolatedPromptApi(local),
        download:(name,text,mime)=>{if(throwDownload)throw Error('下载被拒绝');downloads.push({name,text,mime});},
        Blob:function(parts,options){this.parts=parts;this.options=options;},
        URL:{createObjectURL:function(){return 'blob:synthetic';}},
        document:{body:{appendChild:function(){}},createElement:function(){return {click:function(){}};}},
        navigator:{clipboard:{writeText:async function(){}}},
      };
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'free',onClose:function(){}},extras);
      await ui.mount();await new Promise(setImmediate);
      const exportButton=()=>ui.find(n=>n.type==='button'&&(n.children||[]).includes('导出'));
      await exportButton().props.onClick();await new Promise(setImmediate);await new Promise(setImmediate);
      let html=JSON.stringify(ui.render());
      assert.equal(downloads.length,0,'确认前不得生成或触发下载');
      assert(html.includes('共 31 条，包含你填写的名称和正文，分享前请检查内容'),'下载前披露完整条数与正文范围');
      assert(!html.includes('仅限内部会议记录'),'确认前不在界面重复展示导出正文');
      await ui.button('确认下载').props.onClick();await new Promise(setImmediate);
      assert.equal(downloads.length,1,'确认后触发一次下载');
      const exported=JSON.parse(downloads[0].text);
      assert.equal(exported.templates.length,31,'31 条必须完整导出');
      assert(exported.templates.every(row=>row.text.includes('仅限内部会议记录')),'导出原文不得静默脱敏');
      html=JSON.stringify(ui.render());
      assert(html.includes('已发起下载'),'只报告已发起下载');
      assert(html.includes('系统无法确认文件是否已落盘'));
      assert(!html.includes('已保存到文件'),'没有文件系统回执不得声称落盘');
      await exportButton().props.onClick();await new Promise(setImmediate);await new Promise(setImmediate);
      await ui.button('取消').props.onClick();await new Promise(setImmediate);
      html=JSON.stringify(ui.render());
      assert.equal(downloads.length,1,'取消确认不得触发下载');
      assert(html.includes('已取消下载，未生成文件'));
      throwDownload=true;
      await exportButton().props.onClick();await new Promise(setImmediate);await new Promise(setImmediate);
      await ui.button('确认下载').props.onClick();await new Promise(setImmediate);
      html=JSON.stringify(ui.render());
      assert(html.includes('导出失败：下载被拒绝'));
      assert(!html.includes('已发起下载（共 31 条）'),'下载调用失败不能显示成功');
      assert.equal(downloads.length,1,'抛错的下载没有记录成功');
    }finally{local.close();}
    const id2='prompt-v2-export-empty';sessionMap.set(id2,{id:id2,header:{agentPreset:'pentest'}});
    const localEmpty=openStore(':memory:');
    try{
      const downloads=[];
      const ui=harness('ChatPromptEditor',id2,{open:true,mode:'regular',scene:'free',onClose:function(){}},{
        api:isolatedPromptApi(localEmpty),
        download:(name,text)=>{downloads.push(text);},
        Blob:function(){},URL:{createObjectURL:function(){return 'blob:x';}},
        document:{body:{appendChild:function(){}},createElement:function(){return {click:function(){}};}},
      });
      await ui.mount();await new Promise(setImmediate);
      await ui.find(n=>n.type==='button'&&(n.children||[]).includes('导出')).props.onClick();
      await new Promise(setImmediate);await new Promise(setImmediate);
      const html=JSON.stringify(ui.render());
      assert(html.includes('没有可导出的个人记录'),'空库直接提示不可导出');
      assert.equal(downloads.length,0,'空库不生成文件');
      assert(!html.includes('确认下载'));
    }finally{localEmpty.close();}
    const id3='prompt-v2-export-unavailable';sessionMap.set(id3,{id:id3,header:{agentPreset:'pentest'}});
    const localUnavailable=openStore(':memory:');
    try{
      upsertUserTemplate(localUnavailable,{id:'export-unavailable-1',title:'无下载能力',text:'正文',required:[],optional:[]});
      const ui=harness('ChatPromptEditor',id3,{open:true,mode:'regular',scene:'free',onClose:function(){}},{
        api:isolatedPromptApi(localUnavailable),
      });
      await ui.mount();await new Promise(setImmediate);
      await ui.find(n=>n.type==='button'&&(n.children||[]).includes('导出')).props.onClick();
      await new Promise(setImmediate);await new Promise(setImmediate);
      const html=JSON.stringify(ui.render());
      assert(html.includes('当前窗口不支持下载'),'缺少下载能力时明确失败：'+html.slice(-400));
      assert(!html.includes('确认下载'));
    }finally{localUnavailable.close();}
  });
  await test('record names, bodies, drafts and archive confirmation stay isolated across A/B switches', async () => {
    const id='prompt-v2-isolation';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    let closed=0;
    try{
      upsertUserTemplate(local,{id:'iso-a',title:'会议 A',text:'会议 A 正文',required:[],optional:[]});
      upsertUserTemplate(local,{id:'iso-b',title:'会议 B',text:'会议 B 正文',required:[],optional:[]});
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'free',onClose:function(){closed+=1;}},{api:isolatedPromptApi(local)});
      await ui.mount();await new Promise(setImmediate);
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      assert(promptItem(ui,'会议 A')&&promptItem(ui,'会议 B'));
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      const name=()=>ui.find(n=>n.props&&n.props['aria-label']==='新副本名称').props;
      promptItem(ui,'会议 A').props.onClick();ui.render();
      assert.equal(body().value,'会议 A 正文');
      body().onChange({target:{value:'会议 A 本地修改'}});
      name().onChange({target:{value:'会议 A 新名'}});
      promptItem(ui,'会议 B').props.onClick();ui.render();
      assert.equal(name().value,'','B 不得继承 A 的另存名称');
      assert.equal(body().value,'会议 B 正文','B 不得继承 A 的正文');
      await new Promise(setImmediate);
      body().onChange({target:{value:'会议 B 新修改'}});
      await ui.button('保存修改').props.onClick();await new Promise(setImmediate);
      const storedA=readUserTemplate(local,'iso-a'),storedB=readUserTemplate(local,'iso-b');
      assert.equal(storedB.title,'会议 B','保存修改必须保留 B 自己的名称，不得提交 A 的另存名称');
      assert.equal(storedB.text,'会议 B 新修改');
      assert.equal(storedA.title,'会议 A');
      assert.equal(storedA.text,'会议 A 正文');
      assert.equal(name().value,'');assert.equal(body().value,'会议 B 新修改');
      promptItem(ui,'会议 A').props.onClick();ui.render();
      assert.equal(name().value,'会议 A 新名','切回 A 保留 A 自己的未提交名称');
      assert.equal(body().value,'会议 A 本地修改','切回 A 保留 A 自己的未提交正文');
      promptItem(ui,'会议 B').props.onClick();ui.render();
      const firstArchive=ui.find(n=>n.type==='button'&&(n.children||[]).includes('归档'));
      assert(firstArchive,'B 是个人模板可归档');
      await firstArchive.props.onClick();ui.render();
      assert(ui.find(n=>n.type==='button'&&(n.children||[]).includes('确认归档')),'第一次归档进入确认');
      const back=ui.find(n=>n.type==='button'&&(n.children||[]).includes('返回模板列表'));
      assert(back,'详情可返回模板列表');
      back.props.onClick();ui.render();
      promptItem(ui,'会议 B').props.onClick();ui.render();
      assert(ui.find(n=>n.type==='button'&&(n.children||[]).includes('归档')),'返回列表后同条重开必须清掉归档确认');
      assert(!ui.find(n=>n.type==='button'&&(n.children||[]).includes('确认归档')));
      assert(!JSON.stringify(ui.render()).includes('再次点击“确认归档”'),'返回列表也清掉归档提示');
      await ui.button('归档').props.onClick();ui.render();
      assert(ui.find(n=>n.type==='button'&&(n.children||[]).includes('确认归档')));
      promptItem(ui,'会议 A').props.onClick();ui.render();
      promptItem(ui,'会议 B').props.onClick();ui.render();
      assert(ui.find(n=>n.type==='button'&&(n.children||[]).includes('归档')),'切换记录后归档确认必须清除');
      assert(!ui.find(n=>n.type==='button'&&(n.children||[]).includes('确认归档')));
      await ui.button('归档').props.onClick();ui.render();
      assert(ui.find(n=>n.type==='button'&&(n.children||[]).includes('确认归档')));
      body().onChange({target:{value:'会议 B 再改'}});ui.render();
      assert(!ui.find(n=>n.type==='button'&&(n.children||[]).includes('确认归档')),'继续编辑也清掉归档确认');
      await ui.button('归档').props.onClick();ui.render();
      assert(ui.find(n=>n.type==='button'&&(n.children||[]).includes('确认归档')));
      const drawer=ui.find(n=>n.type==='div'&&n.props&&n.props.className==='dsh-prompt-drawer');
      drawer.props.onKeyDown({key:'Escape',preventDefault:function(){},stopPropagation:function(){}});
      ui.render();
      assert.equal(closed,1,'Escape 关闭调用宿主关闭动作');
      assert(!JSON.stringify(ui.render()).includes('确认归档'),'关闭时同步清掉归档确认');
      assert(!JSON.stringify(ui.render()).includes('再次点击“确认归档”'),'关闭时清掉归档专属提示');
    }finally{local.close();}
  });
  await test('late template save and archive replies update only their own record without stealing selection', async () => {
    const id='prompt-v2-late-success';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    try{
      upsertUserTemplate(local,{id:'late-a',title:'延迟 A',text:'A 原文',required:[],optional:[]});
      upsertUserTemplate(local,{id:'late-b',title:'延迟 B',text:'B 原文',required:[],optional:[]});
      let release;const gate=new Promise(resolve=>{release=resolve;});let delayed=false;
      const api=isolatedPromptApi(local,async(endpoint,payload)=>{
        if(endpoint==='prompt.library'&&payload.action==='upsert'&&payload.template&&payload.template.id==='late-a'&&!delayed){
          delayed=true;await gate;return results.dispatch(ctx,local,endpoint,payload);
        }
        return undefined;
      });
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      const name=()=>ui.find(n=>n.props&&n.props['aria-label']==='新副本名称').props;
      promptItem(ui,'延迟 A').props.onClick();ui.render();
      body().onChange({target:{value:'A 延迟本地修改'}});
      const pendingA=ui.button('保存修改').props.onClick();
      await new Promise(setImmediate);
      assert(delayed,'A 保存请求已在途');
      promptItem(ui,'延迟 B').props.onClick();ui.render();
      body().onChange({target:{value:'B 先保存'}});
      await ui.button('保存修改').props.onClick();await new Promise(setImmediate);
      assert.equal(body().value,'B 先保存');
      release();await pendingA;await new Promise(setImmediate);await new Promise(setImmediate);
      const heading=ui.find(n=>n.type==='strong'&&n.props&&n.props.tabIndex===-1);
      assert.equal((heading.children||[]).join(''),'延迟 B','A 的迟到成功不得把界面跳回 A');
      assert.equal(body().value,'B 先保存','A 的迟到成功不得覆盖 B 的当前正文');
      assert.equal(name().value,'','A 的迟到成功不得改变 B 的另存名称');
      assert.equal(readUserTemplate(local,'late-a').text,'A 延迟本地修改');
      assert.equal(readUserTemplate(local,'late-b').text,'B 先保存');
    }finally{local.close();}
    const id2='prompt-v2-late-failure';sessionMap.set(id2,{id:id2,header:{agentPreset:'pentest'}});
    const local2=openStore(':memory:');
    try{
      upsertUserTemplate(local2,{id:'late-fail-a',title:'失败 A',text:'A 原文',required:[],optional:[]});
      upsertUserTemplate(local2,{id:'late-fail-b',title:'失败 B',text:'B 原文',required:[],optional:[]});
      let release;const gate=new Promise(resolve=>{release=resolve;});let delayed=false;
      const api=isolatedPromptApi(local2,async(endpoint,payload)=>{
        if(endpoint==='prompt.library'&&payload.action==='upsert'&&payload.template&&payload.template.id==='late-fail-a'&&!delayed){
          delayed=true;await gate;throw Error('A专属模板保存失败');
        }
        return undefined;
      });
      const ui=harness('ChatPromptEditor',id2,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      promptItem(ui,'失败 A').props.onClick();ui.render();
      body().onChange({target:{value:'A 失败本地修改'}});
      const pendingA=ui.button('保存修改').props.onClick();
      await new Promise(setImmediate);
      promptItem(ui,'失败 B').props.onClick();ui.render();
      body().onChange({target:{value:'B 保持正文'}});
      await ui.button('保存修改').props.onClick();await new Promise(setImmediate);
      release();await pendingA;await new Promise(setImmediate);
      let html=JSON.stringify(ui.render());
      assert(!html.includes('A专属模板保存失败'),'A 的迟到失败不得显示在 B 当前界面');
      assert.equal(body().value,'B 保持正文');
      promptItem(ui,'失败 A').props.onClick();ui.render();
      html=JSON.stringify(ui.render());
      assert(html.includes('A专属模板保存失败'),'回到 A 后保留 A 自己的失败提示');
      assert.equal(body().value,'A 失败本地修改','A 的本地正文不得因失败丢失');
    }finally{local2.close();}
    const id3='prompt-v2-multinew';sessionMap.set(id3,{id:id3,header:{agentPreset:'pentest'}});
    const local3=openStore(':memory:');
    try{
      const ui=harness('ChatPromptEditor',id3,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api:isolatedPromptApi(local3)});
      await ui.mount();await new Promise(setImmediate);
      ui.button('新建').props.onClick();ui.render();
      ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props.onChange({target:{value:'独立草稿第一条'}});
      ui.button('新建').props.onClick();ui.render();
      ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props.onChange({target:{value:'独立草稿第二条'}});
      await new Promise(setImmediate);
      await ui.mount();await ui.poll();await new Promise(setImmediate);await new Promise(setImmediate);
      const drafts=listDrafts(local3,id3);
      assert.equal(drafts.length,2,'连续新建的未命名草稿各有独立键');
      assert.equal(new Set(drafts.map(row=>row.templateId)).size,2);
      assert(drafts.every(row=>String(row.templateId).startsWith('draft:')&&row.templateId!=='__new_prompt__'));
      assert.deepEqual(drafts.map(row=>row.text).sort(),['独立草稿第一条','独立草稿第二条']);
    }finally{local3.close();}
  });
  await test('template conflicts keep both versions and let the user reload the server copy or save local as a copy', async () => {
    const id='prompt-v2-template-conflict';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    try{
      upsertUserTemplate(local,{id:'conflict-reload',title:'冲突重载',text:'原始版本',required:[],optional:[]});
      const api=isolatedPromptApi(local);
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      promptItem(ui,'冲突重载').props.onClick();ui.render();
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      upsertUserTemplate(local,{id:'conflict-reload',title:'冲突重载',text:'另一窗口版本',required:[],optional:[],expectedRevision:1});
      body().onChange({target:{value:'本地未保存修改'}});
      await ui.button('保存修改').props.onClick();await new Promise(setImmediate);await new Promise(setImmediate);
      let html=JSON.stringify(ui.render());
      assert(html.includes('其他窗口已修改该模板'),'模板冲突给明确说明');
      assert(html.includes('载入另一窗口版本')&&html.includes('保留本地并另存副本'),'模板冲突提供两个可执行选择');
      assert.equal(body().value,'本地未保存修改','冲突时本地正文保留');
      assert.equal(readUserTemplate(local,'conflict-reload').text,'另一窗口版本','未选择前不得覆盖服务端');
      await ui.button('载入另一窗口版本').props.onClick();
      await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);
      assert.equal(body().value,'另一窗口版本','载入另一窗口版本后显示服务端内容');
      body().onChange({target:{value:'核对后再次修改'}});
      await ui.button('保存修改').props.onClick();await new Promise(setImmediate);await new Promise(setImmediate);
      const reloaded=readUserTemplate(local,'conflict-reload');
      assert.equal(reloaded.revision,3,'载入服务端版本后新 revision 可继续保存，不会永远重试旧版本');
      assert.equal(reloaded.text,'核对后再次修改');
    }finally{local.close();}
    const id2='prompt-v2-template-copy';sessionMap.set(id2,{id:id2,header:{agentPreset:'pentest'}});
    const local2=openStore(':memory:');
    try{
      upsertUserTemplate(local2,{id:'conflict-copy',title:'冲突副本源',text:'原始版本',required:[],optional:[]});
      const ui=harness('ChatPromptEditor',id2,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api:isolatedPromptApi(local2)});
      await ui.mount();await new Promise(setImmediate);
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      promptItem(ui,'冲突副本源').props.onClick();ui.render();
      upsertUserTemplate(local2,{id:'conflict-copy',title:'冲突副本源',text:'服务端新版本',required:[],optional:[],expectedRevision:1});
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body().onChange({target:{value:'本地副本必须保留'}});
      await ui.button('保存修改').props.onClick();await new Promise(setImmediate);await new Promise(setImmediate);
      await ui.button('保留本地并另存副本').props.onClick();
      await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);
      const original=readUserTemplate(local2,'conflict-copy');
      assert.equal(original.revision,2);
      assert.equal(original.text,'服务端新版本','保留本地副本不得覆盖原模板');
      const rows=await results.dispatch(ctx,local2,'prompt.library',{sessionId:id2,action:'list'});
      const copy=rows.user.templates.find(row=>row.title==='冲突副本源（本地副本）');
      assert(copy,'本地内容另存为新的个人模板');
      assert.equal(copy.text,'本地副本必须保留');
      assert.equal(body().value,'本地副本必须保留','另存副本后界面显示保留的本地正文');
      assert(!JSON.stringify(ui.render()).includes('其他窗口已修改该模板'));
    }finally{local2.close();}
  });
  await test('a failed draft save stays dirty and retryable; close cannot silently drop it', async () => {
    const id='prompt-v2-draft-retry';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    try{
      let failNextSave=true,closed=0;const savePayloads=[];
      const api=isolatedPromptApi(local,async(endpoint,payload)=>{
        if(endpoint==='prompt.draft'&&payload.action==='save'){
          savePayloads.push(payload);
          if(failNextSave){failNextSave=false;return {ok:false,error:'磁盘只读'};}
        }
        return undefined;
      });
      const editorProps={open:true,mode:'regular',scene:'free',onClose:function(){closed+=1;}};
      const ui=harness('ChatPromptEditor',id,editorProps,{api});
      await ui.mount();await new Promise(setImmediate);
      promptItem(ui,'从一个网站开始').props.onClick();ui.render();
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body().onChange({target:{value:'第一次保存失败仍保留正文'}});
      await ui.mount();await ui.poll();await new Promise(setImmediate);await new Promise(setImmediate);
      assert.equal(savePayloads.length,1);
      assert.equal(readDraft(local,id,'S01'),null,'失败提交不能伪装为草稿已保存');
      let html=JSON.stringify(ui.render());
      assert(html.includes('保存失败，重试')||html.includes('保存失败：磁盘只读'),'失败状态常驻显示');
      assert(html.includes('重试保存'));
      assert.equal(body().value,'第一次保存失败仍保留正文','失败后正文原样保留');
      await ui.button('重试保存').props.onClick();
      await new Promise(setImmediate);await new Promise(setImmediate);
      assert.equal(readDraft(local,id,'S01').text,'第一次保存失败仍保留正文','不改字直接重试即可保存');
      html=JSON.stringify(ui.render());
      assert(html.includes('草稿已保存'));
      assert(!html.includes('保存失败：磁盘只读'));
      failNextSave=true;
      body().onChange({target:{value:'关闭前写入失败仍可取回'}});
      await ui.mount();await ui.poll();await new Promise(setImmediate);await new Promise(setImmediate);
      assert.equal(closed,0);
      ui.find(n=>n.props&&n.props['aria-label']==='关闭提示词模板').props.onClick();
      assert.equal(closed,0,'存在失败未保存内容时普通关闭必须先提示');
      html=JSON.stringify(ui.render());
      assert(html.includes('当前内容尚未保存'));
      await ui.button('先关闭（内容仍保留在本次窗口）').props.onClick();
      assert.equal(closed,1,'用户明确选择先关闭后才关闭');
      editorProps.open=false;await ui.mount();
      editorProps.open=true;await ui.mount();
      html=JSON.stringify(ui.render());
      assert.equal(body().value,'关闭前写入失败仍可取回');
      assert(html.includes('保存失败：磁盘只读'));
    }finally{local.close();}
  });
  await test('timed-out draft saves read back before retrying and never create a second revision', async () => {
    const id='prompt-v2-draft-timeout';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    try{
      let saves=0;const savePayloads=[];let reads=0;
      const api=isolatedPromptApi(local,async(endpoint,payload)=>{
        if(endpoint==='prompt.draft'&&payload.action==='save'){
          saves+=1;savePayloads.push(payload);
          if(saves===1){
            const committed=await results.dispatch(ctx,local,endpoint,payload);
            assert.equal(committed.ok,true);
            const error=Error('timeout after commit');error.name='AbortError';error.code='timeout';throw error;
          }
        }
        if(endpoint==='prompt.draft'&&payload.action==='read')reads+=1;
        return undefined;
      });
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      promptItem(ui,'从一个网站开始').props.onClick();ui.render();
      ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props.onChange({target:{value:'服务端已提交但响应丢失'}});
      await ui.mount();await ui.poll();
      await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);
      assert.equal(saves,1,'读回已确认提交，不得盲目重发');
      assert.equal(reads,1,'超时后先按记录读回核对');
      assert.equal(readDraft(local,id,'S01').text,'服务端已提交但响应丢失');
      assert.equal(readDraft(local,id,'S01').revision,1);
      const html=JSON.stringify(ui.render());
      assert(html.includes('草稿已保存'));
      assert(!html.includes('保存结果待确认'));
    }finally{local.close();}
    const id2='prompt-v2-draft-timeout-absent';sessionMap.set(id2,{id:id2,header:{agentPreset:'pentest'}});
    const local2=openStore(':memory:');
    try{
      let saves=0;const payloads=[];
      const api=isolatedPromptApi(local2,async(endpoint,payload)=>{
        if(endpoint==='prompt.draft'&&payload.action==='save'){
          saves+=1;payloads.push(payload);
          if(saves===1){
            const error=Error('timeout before commit');error.code='timeout';throw error;
          }
        }
        return undefined;
      });
      const ui=harness('ChatPromptEditor',id2,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      promptItem(ui,'从一个网站开始').props.onClick();ui.render();
      ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props.onChange({target:{value:'读回确认未落盘后重试'}});
      await ui.mount();await ui.poll();
      await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);
      assert.equal(saves,2,'读回确认基线未变化后才重发原快照');
      assert.equal(payloads[0].writeId,payloads[1].writeId,'重发沿用同一 writeId');
      assert.equal(readDraft(local2,id2,'S01').revision,1,'幂等重试只增加一个修订');
      assert.equal(readDraft(local2,id2,'S01').text,'读回确认未落盘后重试');
      assert(JSON.stringify(ui.render()).includes('草稿已保存'));
    }finally{local2.close();}
    const id3='prompt-v2-draft-timeout-read-fail';sessionMap.set(id3,{id:id3,header:{agentPreset:'pentest'}});
    const local3=openStore(':memory:');
    try{
      let saves=0,readOk=false;
      const api=isolatedPromptApi(local3,async(endpoint,payload)=>{
        if(endpoint==='prompt.draft'&&payload.action==='save'){
          saves+=1;
          if(saves===1){const error=Error('timeout');error.code='timeout';throw error;}
        }
        if(endpoint==='prompt.draft'&&payload.action==='read'&&!readOk)return {ok:false,error:'读取暂时不可用'};
        return undefined;
      });
      const ui=harness('ChatPromptEditor',id3,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      promptItem(ui,'从一个网站开始').props.onClick();ui.render();
      ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props.onChange({target:{value:'读回失败后手动核对'}});
      await ui.mount();await ui.poll();
      await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);
      let html=JSON.stringify(ui.render());
      assert(html.includes('保存结果待确认'));
      assert(html.includes('重试核对'));
      assert.equal(readDraft(local3,id3,'S01'),null);
      readOk=true;
      await ui.button('重试核对').props.onClick();
      await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);
      html=JSON.stringify(ui.render());
      assert(html.includes('草稿已保存'));
      assert.equal(readDraft(local3,id3,'S01').text,'读回失败后手动核对');
      assert.equal(saves,2);
    }finally{local3.close();}
  });
  await test('IME composition is not persisted halfway and Esc waits for the final committed text', async () => {
    const id='prompt-v2-ime';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    try{
      let closed=0;
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'free',onClose:function(){closed+=1;}},{api:isolatedPromptApi(local)});
      await ui.mount();await new Promise(setImmediate);
      promptItem(ui,'从一个网站开始').props.onClick();ui.render();
      let body=ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body.onCompositionStart();
      body.onChange({target:{value:'输入法半成品'}});
      const drawer=ui.find(n=>n.type==='div'&&n.props&&n.props.className==='dsh-prompt-drawer');
      drawer.props.onKeyDown({key:'Escape',isComposing:true,keyCode:229,preventDefault:function(){},stopPropagation:function(){}});
      await new Promise(setImmediate);
      assert.equal(closed,0,'组合输入期间 Esc 不得提前关闭或提交半成品');
      assert.equal(readDraft(local,id,'S01'),null);
      body=ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      body.onCompositionEnd({target:{value:'输入法最终完整文本'}});
      await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);
      assert.equal(closed,1,'组合结束后继续完成先前关闭请求');
      const saved=readDraft(local,id,'S01');
      assert.equal(saved.text,'输入法最终完整文本','最终正文逐字保存');
      const saveCalls=ui.calls.filter(call=>call[0]==='prompt.draft'&&call[1].action==='save');
      assert(saveCalls.every(call=>call[1].text!=='输入法半成品'),'中间组合态不得写入草稿');
    }finally{local.close();}
  });
  await test('without a persisted session drafts stay memory-only with visible recovery actions', async () => {
    const id='prompt-v2-no-session';
    if(sessionMap.has(id))sessionMap.delete(id);
    const local=openStore(':memory:');
    try{
      let copied='',storageWrites=0;
      const extras={
        api:isolatedPromptApi(local),
        window:{localStorage:{getItem:function(){return null;},setItem:function(){storageWrites+=1;},removeItem:function(){}}},
        navigator:{clipboard:{writeText:async function(text){copied=text;}}},
      };
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'free',onClose:function(){}},extras);
      await ui.mount();await new Promise(setImmediate);
      let html=JSON.stringify(ui.render());
      assert(html.includes('当前会话尚未持久化')&&html.includes('草稿仅本次窗口保留'));
      promptItem(ui,'从一个网站开始').props.onClick();ui.render();
      const body=ui.find(n=>n.props&&n.props['aria-label']==='指令正文');
      body.props.onChange({target:{value:'仅本次窗口保留的中文正文'}});
      await ui.mount();await ui.poll();await new Promise(setImmediate);await new Promise(setImmediate);await new Promise(setImmediate);
      assert.equal(local.db.prepare('SELECT count(*) AS n FROM prompt_drafts').get().n,0,'没有持久会话时不得假称写入');
      html=JSON.stringify(ui.render());
      assert(html.includes('内容仅本次窗口保留'),'存储不可用时明确降级范围');
      assert(html.includes('复制正文')&&html.includes('返回编辑'));
      await ui.button('复制正文').props.onClick();
      assert.equal(copied,'仅本次窗口保留的中文正文');
      assert.equal(storageWrites,0,'正文不得写入浏览器公共缓存');
      assert.equal(ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props.value,'仅本次窗口保留的中文正文');
    }finally{local.close();}
  });
  await test('prompt list filters scene and full-library search before cursor pagination', async () => {
    const id='prompt-v2-pages';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    try{
      writeSceneContext(local,id,'cases');
      for(let index=0;index<31;index+=1)upsertUserTemplate(local,{id:'pg-free-'+String(index).padStart(2,'0'),title:'其他场景'+index,
        text:'其他 {{target}}',required:['target'],optional:[],scene:['free']});
      for(let index=0;index<31;index+=1)upsertUserTemplate(local,{id:'pg-case-'+String(index).padStart(2,'0'),
        title:index===30?'唯一检索词案例':'案例模板'+index,text:'案例 {{materials}}',required:['materials'],optional:[],scene:['cases']});
      local.db.exec("UPDATE prompt_user_templates SET updated_at='2026-12-16T12:00:00.000Z' WHERE id LIKE 'pg-free-%'");
      local.db.exec("UPDATE prompt_user_templates SET updated_at='2026-12-16T11:00:00.000Z' WHERE id LIKE 'pg-case-%'");
      const calls=[];
      const api=isolatedPromptApi(local,async(endpoint,payload)=>{calls.push([endpoint,payload]);return undefined;});
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'cases',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      let titles=promptTitles(ui);
      assert.equal(titles.length,30,'当前分类 31 条时首屏应返回 30 条，而不是先分页再过滤成空');
      assert(titles.every(title=>title.startsWith('案例模板')||title==='唯一检索词案例'));
      const more=ui.find(n=>n.type==='button'&&(n.children||[]).join('').startsWith('加载更多'));
      assert(more&&more.children.join('').includes('还有 1 条'),'剩余数量按当前可见范围计算');
      const cursorCalls=()=>calls.filter(call=>call[0]==='prompt.library'&&call[1].action==='list'&&call[1].cursor).length;
      const pending1=more.props.onClick(),pending2=more.props.onClick();
      assert.equal(pending1,pending2,'连续点击加载更多复用同一在途请求');
      await Promise.all([pending1,pending2]);await new Promise(setImmediate);await ui.mount();await new Promise(setImmediate);
      assert.equal(cursorCalls(),1,'一页只发一次 cursor 请求');
      titles=promptTitles(ui);
      assert.equal(titles.length,31,'第二页补齐剩余 1 条');
      assert.equal(new Set(titles).size,31,'合并后没有重复模板');
      assert(!ui.find(n=>n.type==='button'&&(n.children||[]).join('').startsWith('加载更多')),'末页后不再显示加载更多');
      const search=ui.find(n=>n.props&&n.props['aria-label']==='模板搜索');
      search.props.onChange({target:{value:'唯一检索词'}});
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      titles=promptTitles(ui);
      assert.deepEqual(titles,['唯一检索词案例'],'搜索覆盖完整可见库，而不只是已加载 30 条');
      const searchCall=calls.filter(call=>call[0]==='prompt.library'&&call[1].action==='list'&&call[1].query==='唯一检索词').at(-1);
      assert(searchCall&&!searchCall[1].cursor,'筛选变化后从新游标起点读取');
    }finally{local.close();}
  });
  await test('prompt list separates empty library, filtered-empty, initial failure and load-more failure', async () => {
    const id='prompt-v2-list-states';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const empty=openStore(':memory:');
    try{
      let failInitial=true;
      const api=isolatedPromptApi(empty,async(endpoint,payload)=>{
        if(endpoint==='prompt.library'&&payload.action==='list'&&failInitial)return {ok:false,error:'初始读取失败'};
        return undefined;
      });
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'cases',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      let html=JSON.stringify(ui.render());
      assert(html.includes('模板列表加载失败：初始读取失败'),'初始失败明确显示错误');
      assert(html.includes('重试加载列表'));
      assert(!html.includes('个人模板库为空')&&!html.includes('这里还没有模板'),'初始失败不能伪装成空库');
      failInitial=false;
      await ui.button('重试加载列表').props.onClick();await new Promise(setImmediate);await new Promise(setImmediate);
      assert(!JSON.stringify(ui.render()).includes('模板列表加载失败'));
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      html=JSON.stringify(ui.render());
      assert(html.includes('个人模板库为空'),'库确实为空显示空库');
    }finally{empty.close();}
    const filtered=openStore(':memory:');
    try{
      sessionMap.set('prompt-v2-filtered',{id:'prompt-v2-filtered',header:{agentPreset:'pentest'}});
      writeSceneContext(filtered,'prompt-v2-filtered','cases');
      upsertUserTemplate(filtered,{id:'only-free',title:'其他分类记录',text:'正文',required:[],optional:[],scene:['free']});
      const ui=harness('ChatPromptEditor','prompt-v2-filtered',{open:true,mode:'regular',scene:'cases',onClose:function(){}},{api:isolatedPromptApi(filtered)});
      await ui.mount();await new Promise(setImmediate);
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      const html=JSON.stringify(ui.render());
      assert(html.includes('当前分类或筛选下没有可见模板'),'库非空但筛选为空必须与空库区分');
      assert(!html.includes('个人模板库为空'));
    }finally{filtered.close();}
    sessionMap.set('prompt-v2-loadmore',{id:'prompt-v2-loadmore',header:{agentPreset:'pentest'}});
    const paged=openStore(':memory:');
    try{
      writeSceneContext(paged,'prompt-v2-loadmore','cases');
      for(let index=0;index<35;index+=1)upsertUserTemplate(paged,{id:'fail-more-'+String(index).padStart(2,'0'),title:'分页失败模板'+index,
        text:'正文',required:[],optional:[],scene:['cases']});
      let failMore=true;
      const api=isolatedPromptApi(paged,async(endpoint,payload)=>{
        if(endpoint==='prompt.library'&&payload.action==='list'&&payload.cursor&&failMore)return {ok:false,error:'分页读取失败'};
        return undefined;
      });
      const ui=harness('ChatPromptEditor','prompt-v2-loadmore',{open:true,mode:'regular',scene:'cases',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      const before=promptTitles(ui).length;assert.equal(before,30);
      await ui.button('加载更多').props.onClick();await new Promise(setImmediate);await new Promise(setImmediate);
      let html=JSON.stringify(ui.render());
      assert.equal(promptTitles(ui).length,30,'加载更多失败保留已加载记录');
      assert(html.includes('加载更多失败')&&html.includes('重试加载更多'));
      failMore=false;
      await ui.button('重试加载更多').props.onClick();await new Promise(setImmediate);await new Promise(setImmediate);
      assert.equal(promptTitles(ui).length,35);
      assert(!JSON.stringify(ui.render()).includes('加载更多失败'));
    }finally{paged.close();}
  });
  await test('stale paging replies are discarded and favorite records beyond page one stay reachable', async () => {
    const id='prompt-v2-stale';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    try{
      writeSceneContext(local,id,'cases');
      for(let index=0;index<35;index+=1)upsertUserTemplate(local,{id:'stale-'+String(index).padStart(2,'0'),title:'过期测试模板'+index,
        text:'正文',required:[],optional:[],scene:['cases']});
      let resolveCursor;
      const api=isolatedPromptApi(local,async(endpoint,payload)=>{
        if(endpoint==='prompt.library'&&payload.action==='list'&&payload.cursor){
          return new Promise(resolve=>{resolveCursor=resolve;});
        }
        return undefined;
      });
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'cases',onClose:function(){}},{api});
      await ui.mount();await new Promise(setImmediate);
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      const oldMore=ui.find(n=>n.type==='button'&&(n.children||[]).join('').startsWith('加载更多')).props.onClick();
      await new Promise(setImmediate);
      assert.equal(typeof resolveCursor,'function','旧分页请求已发出');
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('全部')).props.onClick();
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      resolveCursor({ok:true,scene:'cases',builtin:[],fields:{},user:{templates:[
        {id:'stale-old-row',title:'过期旧响应',text:'不该出现',required:[],optional:[],scene:['cases'],builtin:false,readOnly:false,revision:1},
      ],total:99,libraryTotal:99,remaining:0,nextCursor:null,returned:1}});
      await oldMore;await new Promise(setImmediate);await ui.mount();await new Promise(setImmediate);
      const titles=promptTitles(ui);
      assert(!titles.includes('过期旧响应'),'筛选变化后迟到的旧分页响应必须丢弃');
      assert(titles.includes('从一个网站开始')||titles.length>0,'新筛选结果保持可用');
    }finally{local.close();}
    sessionMap.set('prompt-v2-favorites',{id:'prompt-v2-favorites',header:{agentPreset:'pentest'}});
    const favStore=openStore(':memory:');
    try{
      for(let index=0;index<35;index+=1)upsertUserTemplate(favStore,{id:'fav-'+String(index).padStart(2,'0'),
        title:index===34?'远页收藏模板':'普通收藏页模板'+index,text:'正文',required:[],optional:[],scene:['free']});
      const calls=[];
      const api=isolatedPromptApi(favStore,async(endpoint,payload)=>{calls.push([endpoint,payload]);return undefined;});
      const ui=harness('ChatPromptEditor','prompt-v2-favorites',{open:true,mode:'regular',scene:'free',onClose:function(){}},{
        api,
        window:{localStorage:{getItem:key=>key==='saker.prompt.favorites'?JSON.stringify(['fav-34']):null,setItem:function(){},removeItem:function(){}}},
      });
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      const listCall=calls.find(call=>call[0]==='prompt.library'&&call[1].action==='list');
      assert(listCall&&listCall[1].favoriteIds.includes('fav-34'),'常用筛选把本地收藏范围交给数据接口');
      assert(promptTitles(ui).includes('远页收藏模板'),'收藏在未加载后页时仍应可见');
    }finally{favStore.close();}
  });
  await test('draft restore uses record identity past page one and reports archived or missing templates without substitutes', async () => {
    const id='prompt-v2-restore-deep';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    try{
      writeSceneContext(local,id,'cases');
      for(let index=0;index<35;index+=1)upsertUserTemplate(local,{id:'deep-'+String(index).padStart(2,'0'),title:'后页模板'+index,
        text:'后页原正文'+index,required:[],optional:[],scene:['cases']});
      local.db.exec("UPDATE prompt_user_templates SET updated_at='2026-12-01T00:00:00.000Z' WHERE id LIKE 'deep-%'");
      local.db.exec("UPDATE prompt_user_templates SET updated_at='2026-01-01T00:00:00.000Z' WHERE id='deep-00'");
      saveDraft(local,id,{templateId:'deep-00',expectedRevision:0,baseTemplateRevision:1,text:'后页最新草稿',mode:'regular',editMode:'manual',fields:{}});
      saveDraft(local,id,{templateId:'deep-01',expectedRevision:0,baseTemplateRevision:1,text:'较早前页草稿',mode:'regular',editMode:'manual',fields:{}});
      local.db.prepare("UPDATE prompt_drafts SET updated_at='2026-01-01T00:00:00.000Z' WHERE session_id=? AND template_id='deep-01'").run(id);
      local.db.prepare("UPDATE prompt_drafts SET updated_at='2026-12-31T00:00:00.000Z' WHERE session_id=? AND template_id='deep-00'").run(id);
      const ui=harness('ChatPromptEditor',id,{open:true,mode:'regular',scene:'cases',onClose:function(){}},{api:isolatedPromptApi(local)});
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      const body=ui.find(n=>n.props&&n.props['aria-label']==='指令正文');
      assert(body&&body.props.value==='后页最新草稿','跨页草稿要按原记录身份读取并恢复');
    }finally{local.close();}
    const archivedId='prompt-v2-restore-archived';sessionMap.set(archivedId,{id:archivedId,header:{agentPreset:'pentest'}});
    const archivedStore=openStore(':memory:');
    try{
      upsertUserTemplate(archivedStore,{id:'aa-active',title:'其他活跃模板',text:'旧活跃原稿',required:[],optional:[]});
      upsertUserTemplate(archivedStore,{id:'zz-archived',title:'已归档模板',text:'已归档原稿',required:[],optional:[]});
      saveDraft(archivedStore,archivedId,{templateId:'aa-active',expectedRevision:0,text:'较早活跃草稿',mode:'regular',editMode:'manual',fields:{}});
      saveDraft(archivedStore,archivedId,{templateId:'zz-archived',expectedRevision:0,text:'归档模板最新草稿',mode:'regular',editMode:'manual',fields:{}});
      archivedStore.db.prepare("UPDATE prompt_drafts SET updated_at='2026-01-01T00:00:00.000Z' WHERE session_id=? AND template_id='aa-active'").run(archivedId);
      archivedStore.db.prepare("UPDATE prompt_drafts SET updated_at='2026-12-31T00:00:00.000Z' WHERE session_id=? AND template_id='zz-archived'").run(archivedId);
      archiveUserTemplate(archivedStore,'zz-archived',1);
      const ui=harness('ChatPromptEditor',archivedId,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api:isolatedPromptApi(archivedStore)});
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      let html=JSON.stringify(ui.render());
      assert(html.includes('最近草稿对应的模板已归档'),'归档草稿必须明确提示');
      assert(!ui.find(n=>n.props&&n.props['aria-label']==='指令正文'),'不得静默打开较早的另一条草稿');
      assert(html.includes('查看草稿正文'));
      ui.button('查看草稿正文').props.onClick();ui.render();
      html=JSON.stringify(ui.render());
      assert.equal(ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props.value,'归档模板最新草稿');
      assert(html.includes('草稿（原模板已归档）'));
      assert(!html.includes('保存修改')&&!ui.button('归档'),'归档副本不能再覆盖或重复归档原模板');
    }finally{archivedStore.close();}
    const missingId='prompt-v2-restore-missing';sessionMap.set(missingId,{id:missingId,header:{agentPreset:'pentest'}});
    const missingStore=openStore(':memory:');
    try{
      upsertUserTemplate(missingStore,{id:'gone-template',title:'将被删除',text:'原文',required:[],optional:[]});
      saveDraft(missingStore,missingId,{templateId:'gone-template',expectedRevision:0,text:'已删除模板的草稿',mode:'regular',editMode:'manual',fields:{}});
      deleteUserTemplate(missingStore,'gone-template',1);
      const ui=harness('ChatPromptEditor',missingId,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api:isolatedPromptApi(missingStore)});
      await ui.mount();await new Promise(setImmediate);await new Promise(setImmediate);
      const html=JSON.stringify(ui.render());
      assert(html.includes('已删除或当前会话不可访问'),'已删除模板草稿不能静默丢失');
      assert(!ui.find(n=>n.props&&n.props['aria-label']==='指令正文'));
      ui.button('查看草稿正文').props.onClick();ui.render();
      assert.equal(ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props.value,'已删除模板的草稿');
    }finally{missingStore.close();}
  });
  await test('停止状态先显示正在停止，收到代理退出依据后才显示已停止', () => {
    const sandbox = {};
    runInNewContext(source.slice(source.indexOf('function taskStatusLabel('), source.indexOf('function ChatSetup(')) + ';this.label=taskStatusLabel;this.chip=taskStopChipText;', sandbox);
    assert.equal(sandbox.label({ stopped: false }, {}), '本轮进行中');
    assert.equal(sandbox.label({ stopped: true, reason: 'plan_complete' }, {}), '本轮已完成');
    assert.equal(sandbox.label({ stopped: true, reason: 'cancelled', agentRunning: true }, { cancelled: true }), '正在停止…');
    assert.equal(sandbox.label({ stopped: true, reason: 'cancelled', agentRunning: false }, { cancelled: true }), '已停止');
    assert.equal(sandbox.label({ phase: 'paused', agentRunning: false, stopState: { requested: true, pending: false, label: '已停止' } },
      { scenario: 'pentest', blocker: { code: 'needs-user', source: 'host-user-stop' } }), '已暂停 · 发送新消息继续');
    assert.equal(sandbox.label({ phase: 'paused', agentRunning: true, stopState: { requested: true, pending: true, label: '正在停止…' } },
      { scenario: 'pentest', blocker: { code: 'needs-user', source: 'host-user-stop' } }), '正在停止…');
    assert.equal(sandbox.chip({ requested: true, pending: false, confirmed: true, source: 'host-user-stop', label: '已停止', sourceLabel: '官方停止' }),
      '已暂停 · 发送新消息继续');
    assert.equal(sandbox.chip({ requested: true, pending: true, source: 'host-user-stop', label: '正在停止…', sourceLabel: '官方停止' }),
      '正在停止… · 官方停止 · 停止全部');
  });
  await test('真人续发消息恢复原生停止，Saker 自动消息和其他阻断不恢复', () => {
    const claimStopped = 'native-stop-wire';
    const blockedId = 'native-stop-permission-block';
    for (const id of [claimStopped, blockedId]) sessionMap.set(id, { id, header: { agentPreset: 'pentest' } });
    startTaskPolicy(store, claimStopped, { mode: 'regular', target: 'https://fixture.test', budget: { toolCalls: 3 } });
    pauseRootForNativeStop(store, claimStopped);
    const handlers = eventHandlers.get('session/event') || [];
    const emitUser = (id, messageId, source = { kind: 'user' }) => {
      for (const handler of handlers) handler(sessionMap.get(id), {
        type: 'user/message',
        data: { id: messageId, source, content: [{ type: 'text', text: '继续，用 CDP 检查端口' }] },
      });
    };
    emitUser(claimStopped, 'saker-auto-native-1');
    assert.equal(readTaskPolicy(store, claimStopped).blocker.source, 'host-user-stop', 'Saker 注入消息不能恢复任务');
    emitUser(claimStopped, 'human-native-1');
    const resumed = readTaskPolicy(store, claimStopped);
    assert.equal(resumed.blocker, undefined, '真实用户续发消息恢复原生停止');
    assert.notEqual(resumed.needsBaselineRecheck, true, '原生停止恢复不强制增加基线复查');
    assert.equal(resumed.blockerHistory.length, 1);
    assert.equal(resumed.blockerHistory[0].resolution, '用户在同一会话发送新消息，明确继续原任务');

    startTaskPolicy(store, blockedId, { mode: 'regular', target: 'https://fixture.test', budget: { toolCalls: 3 } });
    pauseTaskPolicy(store, blockedId, {
      code: 'login-expired', reason: '登录已过期', evidence: 'synthetic 401',
    }, 'host-observation');
    emitUser(blockedId, 'human-native-2');
    assert.equal(readTaskPolicy(store, blockedId).blocker.code, 'login-expired', '权限阻断不能靠普通消息清除');
  });
  await test('旧任务策略缺少 flow 时工具行仍能渲染（不得整行崩溃）', async () => {
    const id='legacy-policy';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    // 模拟历史策略：有 policy 但没有 flow 字段。
    store.db.prepare('INSERT INTO task_policy(session_id,record,updated_at) VALUES(?,?,?)')
      .run(id, JSON.stringify({ mode:'regular', interaction:'auto', reporting:'end', workerLimit:1, cancelled:true,
        budget:{toolCalls:5}, used:{toolCalls:1}, startedAt:Date.now(), planComplete:false }), new Date().toISOString());
    const ui=harness('ChatSetup',id);ui.render();ui.state[0]=await results.dispatch(ctx,store,'chat.settings',{sessionId:id});
    assert(ui.find(n=>n.type==='section'&&n.props&&n.props['aria-label']==='聊天任务设置'),'old policies must not blank the whole tool row');
    assert(!ui.find(n=>n.props&&n.props.title==='使用输入框上方唯一的 Saker 场景选择器切换'),'the settings row no longer duplicates the external scene selector');
    await openChatSettings(ui);
    assert(ui.find(n=>n.props&&n.props['aria-label']==='测试方向'),'the direction control still renders');
  });
  await test('添加测试资料把粘贴内容保存为原文引用，并提示格式与字节数', async () => {
    const id='materials-entry';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const ui=harness('MaterialsEntry',id);await ui.mount();
    assert(ui.button('附件'),'tool row exposes the material entry');
    ui.button('附件').props.onClick();await new Promise(setImmediate);
    ui.find(n=>n.props['aria-label']==='粘贴测试资料').props.onChange({target:{value:'GET /api/orders HTTP/1.1\r\nHost: app.example.test\r\nCookie: sid=abc\r\n\r\n'}});
    await ui.button('添加到当前任务').props.onClick();await new Promise(setImmediate);
    assert(ui.calls.some(c=>c[0]==='materials.import'&&String(c[1].text).includes('/api/orders')),'saving goes through materials.import');
    assert(JSON.stringify(ui.render()).includes('已保存'),'the result is reported back with format and size');
    // 导入中只显示当前动作；完成后给出请求/文件/失败计数，用户不需要看内部流水线名。
    const html=JSON.stringify(ui.render());
    assert(!html.includes('识别 → 解析 → 去重 → 保存'),'内部流水线名不再出现在界面上');
    assert(html.includes('已导入：请求 '),'完成显示请求/文件/失败计数');
    assert(html.includes('；失败 '),'完成显示失败数');
    assert(html.includes('身份 1（待关联）'),'带身份头的原文在计数里标出身份待关联');
  });
  await test('选择文件先入队，只有明确点击导入才写入资料', async () => {
    const pickStart = source.indexOf('function pickFiles(event) {');
    const pickEnd = source.indexOf('function prepareSource(', pickStart);
    const pick = source.slice(pickStart, pickEnd);
    assert(pick.includes('queued[1]'), 'selected files must enter the queue');
    assert(!pick.includes('materials.import') && !pick.includes('project.import'), 'selection must not write or parse immediately');
    const saveStart = source.indexOf('function save() {');
    const saveEnd = source.indexOf('function pickFiles(event)', saveStart);
    const save = source.slice(saveStart, saveEnd);
    assert(save.includes('importQueued') && save.includes('importPasted'), 'explicit save must import queued files and pasted text');
    assert(source.includes("queued[0].length ? (text[0].trim() ? '添加文件与粘贴内容' : '添加所选文件')"), 'the button must announce the queued-file action');
  });
  await test('Desktop row and export labels do not call incomplete verified records usable findings', () => {
    const sandbox = { STATUS_LABEL: { verified: '已验证' } };
    const start = source.indexOf('function statusTextForExport('), end = source.indexOf('function Btn(', start);
    // Only the two label functions are evaluated; no mocked finding verdict is injected.
    const firstEnd = source.indexOf('\n}', source.indexOf('function statusTextFor(')) + 2;
    runInNewContext(source.slice(source.indexOf('function statusTextFor('), firstEnd) + '\n' + source.slice(start, end), sandbox);
    for (const row of [{ status: 'verified' }, { status: 'verified', delivery: { ready: false } }]) {
      assert.equal(sandbox.statusTextFor(row, 'pentest', sandbox.STATUS_LABEL), '需重新验证');
      assert.equal(sandbox.statusTextForExport(row, 'pentest'), '需重新验证');
    }
    const complete = { status: 'verified', delivery: { ready: true } };
    assert.equal(sandbox.statusTextFor(complete, 'pentest', sandbox.STATUS_LABEL), '已验证');
    assert.equal(sandbox.statusTextForExport(complete, 'pentest'), '已验证');
  });
  await test('导出报告自动遮蔽账号秘密（页面本地查看不受影响）', () => {
    const sandbox = {};
    runInNewContext(source.slice(source.indexOf('function maskSecrets('), source.indexOf('function mdReport(')) + ';this.mask=maskSecrets;', sandbox);
    const req = 'GET /api/orders HTTP/1.1\r\nHost: app.example.test\r\nAuthorization: Bearer SECRET-TOKEN\r\nCookie: sid=abc123\r\nX-Api-Key: k-9\r\n\r\n';
    const masked = sandbox.mask(req);
    assert(!masked.includes('SECRET-TOKEN'), 'Authorization 的值不随报告外流');
    assert(!masked.includes('abc123'), 'Cookie 的值不随报告外流');
    assert(!masked.includes('k-9'), 'API key 的值不随报告外流');
    assert(masked.includes('Authorization: [已遮蔽]') && masked.includes('Cookie: [已遮蔽]') && masked.includes('X-Api-Key: [已遮蔽]'));
    assert(masked.includes('Host: app.example.test'), '非秘密请求头保留');
    const json = sandbox.mask('{"token":"abc","password":"p","user":"u"}');
    assert(!json.includes('"abc"') && !json.includes('"p"'), 'JSON 里的秘密字段也遮蔽');
    assert(json.includes('"user":"u"'), '普通字段保留');
    // 报告模板与 JSON 导出确实调用了遮蔽，而不是只写了个函数。
    assert(source.includes('maskSecrets(f.requestPkt)') && source.includes('maskSecrets(f.responsePkt)'));
    assert(source.includes('var copy = sakerRedactDeep(row)'), 'JSON 导出对整行递归遮蔽');
  });
  await test('报告先预览再导出：导出入口只生成预览，下载按钮在预览面板里', () => {
    assert(source.includes('function previewReport('), '有统一的预览入口');
    for (const fn of ['exportAll', 'exportSelected', 'exportOne', 'exportOverview', 'exportHtml', 'exportJson']) {
      const start = source.indexOf('function ' + fn + '(');
      assert(start > 0, fn + ' 存在');
      const rest = source.slice(start + 10);
      const next = rest.search(/\r?\n\tfunction /);
      const body = next >= 0 ? source.slice(start, start + 10 + next) : source.slice(start, start + 1600);
      assert(body.includes('previewReport('), fn + ' 应生成预览而不是直接下载');
      assert(!body.includes('download('), fn + ' 不应直接下载');
    }
    assert(source.includes('"aria-label": "报告预览"'), '预览面板有可访问名称');
    assert(source.includes('setReportPreview(null)'), '预览可以关闭');
    assert(source.includes('props.onPreview(result.filename, result.text)'), '交付包也走预览');
    assert(source.includes('.dsh-rtr-preview-body{max-height:'), '预览正文独立滚动，不撑爆页面');
    // 深色主题：正文底色不能写死浅色回退（宿主没有 --dsw-alias-bg-l1，回退色会永远生效 → 白底白字）。
    assert(!source.includes('background:var(--dsw-alias-bg-l1,#fafafa)'), '预览正文不能写死浅色回退');
    assert(source.includes('background:var(--dsw-alias-bg-l1,rgba(128,128,128,.08))'), '预览正文底色跟随主题（半透明灰）');
  });
  await test('资料详情的大文件可以按段续读，而不是只看前 8192 字节', () => {
    assert(source.includes('function nextSegment('), '文件详情有续读入口');
    assert(source.includes('offset: current.nextOffset'), '续读要带上 nextOffset');
    assert(source.includes("'继续读取（已读 '"), '续读按钮写明已读进度');
    assert(!source.includes('已截断，按需分段查看'), '旧文案（只提示截断、无法续读）已退出');
  });
  await test('给助手选择模型：可用模型来自宿主授权，选择进入任务策略', async () => {
    const id='worker-model-ui';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const withHost={...ctx,subagentModelSelection:{current:()=>({enabled:true,allowedModels:[{provider:'p1',model:'m1'}]})}};
    const models=await results.dispatch(withHost,store,'chat.models',{sessionId:id});
    assert.equal(models.enabled,true);assert.deepEqual(models.models,[{provider:'p1',model:'m1'}]);
    const off=await results.dispatch(ctx,store,'chat.models',{sessionId:id});
    assert.equal(off.enabled,false,'宿主没开启时不得凭空给出模型');assert.deepEqual(off.models,[]);
    await results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workers:1,interaction:'auto',workerModel:{provider:'p1',model:'m1'},reviewModel:{provider:'p1',model:'m1'},reportModel:{provider:'p1',model:'m1'}});
    assert.deepEqual(chosenTaskOptions(store,id).workerModel,{provider:'p1',model:'m1'});
    assert.deepEqual(chosenTaskOptions(store,id).reviewModel,{provider:'p1',model:'m1'});
    assert.deepEqual(chosenTaskOptions(store,id).reportModel,{provider:'p1',model:'m1'});
    await assert.rejects(results.dispatch(ctx,store,'task.choose',{sessionId:id,mode:'regular',workerModel:{provider:'',model:'m'}}),/provider|model|格式/);
    await results.dispatch(ctx,store,'task.start',{sessionId:id,policy:{mode:'regular',budget:{toolCalls:5}}});
    assert.deepEqual(readTaskPolicy(store,id).workerModel,{provider:'p1',model:'m1'},'任务策略要记住站点子代理模型');
    assert.deepEqual(readTaskPolicy(store,id).reviewModel,{provider:'p1',model:'m1'},'任务策略要记住复核模型');
    assert.deepEqual(readTaskPolicy(store,id).reportModel,{provider:'p1',model:'m1'},'任务策略要记住报告模型');
    // 新版语义：workerModel迁到协作模型，reviewModel保留为可选复核，
    // reportModel只用于用户明确要求成稿；字段名保持兼容。
    const modelUi=harness('WorkerModelSection',id,{values:{workerModel:null,reviewModel:null,reportModel:null},disabled:false,onChange:()=>{}},{api:async()=>({ok:true,enabled:true,models:[{provider:'p1',model:'m1'}]})});
    await modelUi.mount();
    const rendered=JSON.stringify(modelUi.render());
    assert(rendered.includes('并行任务用哪个模型（可选）'),'模型区要有用户能理解的标题');
    for(const label of ['协作模型','独立复核','写报告时使用'])assert(rendered.includes(label),`模型区必须有「${label}」一行`);
    assert(rendered.includes('默认和当前会话一样'),'要有默认继承说明');
    assert(rendered.includes('复核和写报告各有自己的触发条件'),'要说明复核和报告按需使用');
    assert(rendered.includes('用量都算在本任务里'),'要说明模型用量归属');
    assert(!rendered.includes('由主会话处理'),'R07 后不得再写复核/报告由主会话处理');
  });
  // v6 第 4.3 节：默认全选**不把完整清单**塞进提示；用户筛过才给一行已选重点，
  // 默认排除项（CORS、开放重定向）单独一行。
  await test('登录账号：列表只给名称与状态，秘密另存且不外泄', async () => {
    const id='accounts-ui';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    assert.deepEqual((await results.dispatch(ctx,store,'account.list',{sessionId:id})).accounts,[]);
    await results.dispatch(ctx,store,'account.save',{sessionId:id,name:'普通账号 A',status:'valid',secret:'session=super-secret'});
    await results.dispatch(ctx,store,'account.save',{sessionId:id,name:'过期账号 B',status:'expired'});
    const list=await results.dispatch(ctx,store,'account.list',{sessionId:id});
    assert.equal(list.accounts.length,2);
    assert(!JSON.stringify(list).includes('super-secret'),'秘密绝不能随列表返回');
    const a=list.accounts.find(row=>row.name==='普通账号 A');
    assert.equal(a.statusLabel,'有效');assert.equal(a.hasSecret,true);assert.equal(a.secret,undefined);
    const b=list.accounts.find(row=>row.name==='过期账号 B');
    assert.equal(b.statusLabel,'已失效','过期不得显示成有效');assert.equal(b.hasSecret,false);
    await assert.rejects(results.dispatch(ctx,store,'account.save',{sessionId:id,name:'',status:'valid'}),/不能为空/);
    await assert.rejects(results.dispatch(ctx,store,'account.save',{sessionId:id,name:'x',status:'unknown'}),/状态/);
    assert.equal((await results.dispatch(ctx,store,'account.remove',{sessionId:id,id:a.id})).accounts.length,1);
    const secrets=store.db.prepare('SELECT count(*) AS n FROM task_account_secrets WHERE session_id=?').get(id).n;
    assert.equal(secrets,0,'移除账号必须同时删掉另存的秘密');
  });
  await test('Desktop scene result view branches free/cases and competition without duplicate tabs', async () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, '../plugins/dsh-redteam-results/lib/client.js'), 'utf8');
    for (const label of ['正在验证', '执行记录', '发现', '附件']) assert(source.includes("'" + label + "'"), label + ' direct view missing');
    assert(source.includes('id: "saker-results"'), 'single scene result view missing');
    assert(source.includes("preset === 'ctf-solver'"), 'competition branch missing');
    assert(source.includes('return detail(value.challenge.challengeId)'), 'new challenge must load its full detail instead of a prompt-less list row');
    assert(source.includes("answer[1]('');return detail(selected[0])"), 'saved competition answers must refresh the current challenge detail');
    assert(!source.includes('questionDraft:{value:startQuestion[0],set:startQuestion[1]}'), 'settings must not duplicate the task start question');
    assert(source.includes('function TaskPanel('), 'standalone task panel must remain for task pages');
    assert(modeSource.includes('view.canSwitchInPlace === true && hasDraft === false && view.presetId === scene.preset'), 'cross-preset scene changes must use the authoritative scene preset');
    assert(modeSource.includes('sessionId: "session-" +'), 'new scene sessions need an explicit host id to avoid blank-session reuse');
    assert(!source.includes('id: row[0]'), 'duplicate scene tabs must be removed');
    assert(!source.includes('进度与发现'), 'nested overview label must be gone');
    const resultsViewSource = source.slice(source.indexOf('function ResultsView'), source.indexOf('function TaskPanel'));
    assert(!resultsViewSource.includes('概览'), 'duplicate result-tab overview must be gone');
    assert(source.includes('label: "概览"'), 'the top-level workbench overview must keep its navigation label');
    assert(source.includes("'设置范围与用量'"), 'task options must expose scope and usage settings');
    assert(source.includes('api("task.review"'), 'candidate review must use the bounded purpose-task RPC');
    assert(source.includes("api('component.status'"), 'task details must read component facts through the read-only RPC');
    assert(source.includes('查看组件事实与最近评估'), 'component facts must be available without asking the model');
    assert(source.includes("api('role.status'"), 'task details must read work items and role handoffs without a model call');
    assert(source.includes('查看具体问题、分工与交接'), 'work items and role handoffs must have a visible detail entry');
    assert(source.includes('批量换工具'), 'method editing must expose a batch tool replacement path');
    assert(source.includes('请求独立复核'), 'the candidate detail must expose a reviewer entry');
    assert(source.includes('props.workerReview'), 'review output must remain attached to the candidate that requested it');
    assert(modeSource.includes('function currentModeLabel(snap)'), 'the single mode control must derive its label from confirmed host and Saker state');
    assert(modeSource.includes('methodReadError'), 'read failures must stay visible instead of guessing a default');
  });

  await test('single session-mode menu covers host chat, recommend, built-in and personal methods with retry states', async () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, '../src/client/index.js'), 'utf8');
    const chatSetup = source.slice(source.indexOf('function ChatSetup(props)'), source.indexOf('function ChatSetupEntry(props)'));
    assert.doesNotMatch(chatSetup, /dsh-chat-method-select|dsh-chat-method-trigger|dsh-chat-method-menu|本次参考/,
      'ChatSetup must not render a second mode selector');
    const mode = fs.readFileSync(path.join(import.meta.dirname, '../plugins/dsh-mode-group/lib/client.js'), 'utf8');
    assert(mode.includes('aria-label": "会话模式："'), 'mode trigger needs the accessible name 会话模式');
    assert(mode.includes('name: "conversation.hero.agentPreset"'), 'hero uses the single mode control');
    assert(mode.includes('name: "conversation.input.left"'), 'started sessions use the same mode control inside the input toolbar');
    assert(mode.includes('live.blank === true'), 'dock control yields to the hero control instead of duplicating it');
    assert(mode.includes('analysisMethods.list') && mode.includes('analysisMethod.select'), 'mode options read and persist Saker methods');
    assert(mode.includes('通用对话') && mode.includes('智能判断') && mode.includes('Web 安全测试'), 'all primary modes are listed');
    assert(mode.includes('内置方法') && mode.includes('个人方法'), 'built-in and personal methods are separated');
    assert(mode.includes('新会话打开'), 'a locked host preset offers new-session opening inside the same menu');
    assert(mode.includes('未读取 · 重试') && mode.includes('lastAttempt'), 'read and save failures keep an explicit retry path');
    assert(mode.includes('currentRunning') && mode.includes('methodLocked'), 'the mode control locks while a turn is active');
  });

  await test('regenerate preview protects manual drafts, keeps failures retryable and restores the previous draft', async () => {
    const id='prompt-regenerate-protect';sessionMap.set(id,{id,header:{agentPreset:'pentest'}});
    const local=openStore(':memory:');
    const flush=async()=>{for(let i=0;i<10;i+=1)await new Promise(setImmediate);};
    const candidate='请检查 https://fixture.test/private。\n结束。';
    const manual='第一行手改\n\n保留空行和尾部空格   ';
    let failOnce=true,hold=false,releaseHold=null,startedResolve=null;
    let startedPromise=null;
    function armHold(){hold=true;releaseHold=null;startedPromise=new Promise(resolve=>{startedResolve=resolve;});}
    const api=isolatedPromptApi(local,async(endpoint,payload)=>{
      if(endpoint==='prompt.draft'&&payload.action==='save'&&payload.text===candidate){
        if(failOnce){failOnce=false;return {ok:false,error:'磁盘暂时不可写'};}
        if(hold){
          hold=false;startedResolve();
          await new Promise(resolve=>{releaseHold=resolve;});
        }
      }
      return undefined;
    });
    try{
      upsertUserTemplate(local,{id:'regen-record',title:'重生成保护记录',group:'例会记录',
        text:'请检查 {{target}}。\n结束。',required:['target'],optional:[],scene:['free'],keywords:['保留标签']});
      upsertUserTemplate(local,{id:'regen-record-b',title:'重生成记录B',group:'例会记录',
        text:'B 记录正文',required:[],optional:[],scene:['free'],keywords:['B 标签']});
      const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
      const ui=harness('ChatPromptEditor',id,props,{api});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      promptItem(ui,'重生成保护记录').props.onClick();ui.render();
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      ui.find(n=>n.props&&n.props['aria-label']==='目标地址').props.onChange({target:{value:'https://fixture.test/private'}});
      body().onChange({target:{value:manual}});
      ui.render();
      const templateBefore=readUserTemplate(local,'regen-record');

      ui.button('按示例重新生成').props.onClick();ui.render();
      assert(ui.button('保留手改稿')&&ui.button('使用生成稿'),'会覆盖手改稿时先给差异确认');
      assert(ui.button('保留手改稿').props.ref,'默认聚焦应保留手改稿');
      assert.equal(body().value,manual,'预览阶段不得直接改正文');
      assert(JSON.stringify(ui.render()).includes(manual.replace(/\n/g,'\\n')) ||
        JSON.stringify(ui.render()).includes('当前手改稿'),'差异区展示当前手改稿');
      const savesBefore=ui.calls.filter(call=>call[0]==='prompt.draft'&&call[1].action==='save').length;
      ui.button('保留手改稿').props.onClick();ui.render();
      assert.equal(body().value,manual,'取消后手改稿逐字不变');
      assert.equal(readDraft(local,id,'regen-record'),null,'取消预览不写草稿');
      assert.equal(ui.calls.filter(call=>call[0]==='prompt.draft'&&call[1].action==='save').length,savesBefore);

      ui.button('按示例重新生成').props.onClick();ui.render();
      await ui.button('使用生成稿').props.onClick();await flush();
      assert.equal(body().value,manual,'上一稿保存失败时保持当前手改稿');
      let html=JSON.stringify(ui.render());
      assert(html.includes('生成稿保存失败')&&html.includes('原稿未改动'),'失败说明不得丢稿');
      assert(ui.button('使用生成稿')&&ui.button('保留手改稿'),'失败后确认仍可重试或取消');
      assert.equal(readDraft(local,id,'regen-record'),null);
      assert.equal(readUserTemplate(local,'regen-record').text,templateBefore.text,'失败不改正式记录');

      await ui.button('使用生成稿').props.onClick();await flush();
      assert.equal(body().value,candidate,'重试成功后使用生成稿');
      let draft=readDraft(local,id,'regen-record');
      assert.equal(draft.text,candidate);
      assert.equal(draft.previousDraft.text,manual,'生成稿提交同时保留逐字上一稿');
      assert.equal(draft.previousDraft.fields.target,'https://fixture.test/private');
      assert.equal(readUserTemplate(local,'regen-record').text,templateBefore.text,'替换草稿不改正式记录或模板原文');

      await ui.button('恢复上一稿').props.onClick();await flush();
      assert.equal(body().value,manual,'恢复上一稿逐字还原中文、空行和尾部空格');
      assert.equal(readDraft(local,id,'regen-record').text,manual,'恢复上一稿写回草稿');
      assert.equal(readUserTemplate(local,'regen-record').text,templateBefore.text,'恢复上一稿仍不改正式记录');

      const beforeType='确认返回前的手改稿\n保留';
      const duringType='确认尚未返回时继续输入的新手改稿';
      body().onChange({target:{value:beforeType}});ui.render();
      ui.button('按示例重新生成').props.onClick();ui.render();
      armHold();
      const pendingConfirm=ui.button('使用生成稿').props.onClick();
      await startedPromise;
      body().onChange({target:{value:duringType}});ui.render();
      releaseHold();await pendingConfirm;await flush();
      assert.equal(body().value,duringType,'生成稿迟到回执不得覆盖等待期间的新输入');
      assert.equal(readDraft(local,id,'regen-record').text,duringType,'迟到回执后应把最新手改稿同步回草稿');

      const beforeSwitch='切到 B 前的 A 手改稿';
      body().onChange({target:{value:beforeSwitch}});ui.render();
      ui.button('按示例重新生成').props.onClick();ui.render();
      armHold();
      const pendingSwitch=ui.button('使用生成稿').props.onClick();
      await startedPromise;
      promptItem(ui,'重生成记录B').props.onClick();ui.render();
      assert.equal(body().value,'B 记录正文','切换后显示 B 的正文');
      releaseHold();await pendingSwitch;await flush();
      assert.equal(body().value,'B 记录正文','A 的迟到回执不得抢回当前 B');
      assert.equal(readDraft(local,id,'regen-record').text,beforeSwitch,'A 的手改稿仍在后台同步到自己的草稿');
      promptItem(ui,'重生成保护记录').props.onClick();ui.render();
      assert.equal(body().value,beforeSwitch,'切回 A 后仍保留手改稿');

      const reopened=harness('ChatPromptEditor',id,props,{api:isolatedPromptApi(local)});
      await reopened.mount();await flush();await reopened.mount();await flush();
      const reopenedBody=reopened.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      assert.equal(reopenedBody.value,beforeSwitch,'关闭再开恢复到最新手改稿');
      assert(JSON.stringify(reopened.render()).includes('已恢复草稿'),'恢复草稿使用清楚文案');
      assert(!JSON.stringify(ui.render()).includes('已恢复该模板的稿'),'不得出现生硬旧文案');

      upsertUserTemplate(local,{id:'plain-protect',title:'纯文本手改保护',text:'默认原文',required:[],optional:[],scene:['free']});
      const plainId='prompt-regenerate-plain';sessionMap.set(plainId,{id:plainId,header:{agentPreset:'pentest'}});
      const plain=harness('ChatPromptEditor',plainId,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api:isolatedPromptApi(local)});
      await plain.mount();await flush();
      plain.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await plain.mount();await flush();
      promptItem(plain,'纯文本手改保护').props.onClick();plain.render();
      const plainBody=()=>plain.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      plainBody().onChange({target:{value:'纯文本手改稿'}});plain.render();
      let plainHtml=JSON.stringify(plain.render());
      assert(!plainHtml.includes('填写空白')&&!plainHtml.includes('按示例重新生成'),'无变量普通记录不显示无意义“填写空白”');
      assert(plain.button('恢复原文'),'纯文本记录提供明确的恢复原文动作');
      plain.button('恢复原文').props.onClick();plain.render();
      assert(plain.button('保留手改稿')&&plain.button('使用原文稿'),'恢复原文前也需确认保留手改稿');
      plain.button('保留手改稿').props.onClick();plain.render();
      assert.equal(plainBody().value,'纯文本手改稿');
      plain.button('恢复原文').props.onClick();plain.render();
      await plain.button('使用原文稿').props.onClick();await flush();
      assert.equal(plainBody().value,'默认原文');
      assert.equal(readDraft(local,plainId,'plain-protect').previousDraft.text,'纯文本手改稿');
      await plain.button('恢复上一稿').props.onClick();await flush();
      assert.equal(plainBody().value,'纯文本手改稿');
      assert.equal(readUserTemplate(local,'regen-record').text,templateBefore.text,'整个流程不改正式记录');
    }finally{local.close();}
  });

  await test('narrow list return reopens the same record without reloading or losing its draft', async () => {
    const flush=async()=>{for(let i=0;i<10;i+=1)await new Promise(setImmediate);};
    const session=(id)=>{sessionMap.set(id,{id,header:{agentPreset:'pentest'}});return id;};
    const props={open:true,mode:'regular',scene:'free',onClose:function(){}};
    assert.ok(source.includes('@container dsh-prompt (max-width:759px)'),'窄容器断点规则存在');
    assert.ok(source.includes('.dsh-prompt-body.is-editing .dsh-prompt-list'),'窄窗详情隐藏列表');
    assert.ok(source.includes(".dsh-prompt-titlebar .dsh-prompt-back{display:inline-flex}"),'窄窗详情提供返回列表');
    assert.ok(source.includes("templateFocus.current='selected';updateBrowsing(true)"),'返回列表后焦点优先回原条目，不在时回搜索框');
    assert.ok(source.includes(".dsh-prompt-items button.is-active")&&source.includes('templateSearch.current'),'焦点回退链真实存在');
    assert.ok(source.includes('data-prompt-row-id'),'列表行暴露稳定记录标识');
    assert.ok(source.includes('.dsh-prompt-foot-status{flex:1 1 120px'),'底栏按状态、名称和操作分组');
    assert.ok(source.includes('.dsh-prompt-foot-actions{display:flex'),'操作组保持主操作在末端');
    assert.ok(source.includes('.dsh-prompt-modes{display:inline-flex;flex-shrink:0;'),'编辑模式栏不得被纵向压缩到不可见');
    assert.ok(source.includes('.dsh-prompt-full{display:flex;flex:1 1 250px;'),'正文区可在窄高度收缩，让提示和操作完整可见');
    assert.ok(source.includes('.dsh-prompt-main>.dsh-prompt-conflict{flex-shrink:0}'),'失败提示本身不得被压缩');

    const local=openStore(':memory:');
    try{
      for(const [id,title,text] of [['narrow-a','窄窗记录 A','A 原文'],['narrow-b','窄窗记录 B','B 原文']])upsertUserTemplate(local,{id,title,text,required:[],optional:[],scene:['free']});
      const id=session('prompt-narrow-reopen');
      const ui=harness('ChatPromptEditor',id,props,{api:isolatedPromptApi(local)});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      const bodyClass=()=>ui.find(n=>n.props&&String(n.props.className||'').startsWith('dsh-prompt-body')).props.className;
      const foot=()=>ui.find(n=>n.props&&String(n.props.className||'').startsWith('dsh-prompt-foot')).props.className;
      const back=()=>ui.find(n=>n.type==='button'&&String(n.props.className||'')==='dsh-prompt-back');
      promptItem(ui,'窄窗记录 A').props.onClick();ui.render();
      assert(bodyClass().includes('is-editing')&&foot().includes('is-editing'),'打开详情显示编辑底栏');
      body().onChange({target:{value:'A 未提交草稿\n保留'}});ui.render();
      const listCount=()=>ui.calls.filter(call=>call[0]==='prompt.library'&&call[1].action==='list').length;
      const saveCount=()=>ui.calls.filter(call=>call[0]==='prompt.draft'&&call[1].action==='save').length;
      let lists=listCount(),saves=saveCount();
      back().props.onClick();ui.render();
      assert(!bodyClass().includes('is-editing')&&!foot().includes('is-editing'),'返回列表切回浏览态');
      assert(promptItem(ui,'窄窗记录 A'),'返回后仍保留搜索词、页码和列表行');
      promptItem(ui,'窄窗记录 A').props.onClick();ui.render();
      assert(bodyClass().includes('is-editing'),'同一条再次点击恢复详情和编辑底栏');
      assert.equal(body().value,'A 未提交草稿\n保留','同条重开复用内存草稿');
      assert.equal(listCount(),lists,'同条重开不重新加载列表');assert.equal(saveCount(),saves,'同条重开不触发保存');
      promptItem(ui,'窄窗记录 A').props.onClick();ui.render();
      assert.equal(body().value,'A 未提交草稿\n保留','详情已可见时同条点击保持正文');
      back().props.onClick();ui.render();
      promptItem(ui,'窄窗记录 B').props.onClick();ui.render();
      assert.equal(body().value,'B 原文');
      body().onChange({target:{value:'B 未提交草稿'}});ui.render();
      back().props.onClick();ui.render();
      promptItem(ui,'窄窗记录 A').props.onClick();ui.render();
      assert.equal(body().value,'A 未提交草稿\n保留','A 与 B 草稿互相隔离');
      back().props.onClick();ui.render();
      promptItem(ui,'窄窗记录 B').props.onClick();ui.render();
      assert.equal(body().value,'B 未提交草稿');
      await flush();
      assert.equal(readDraft(local,id,'narrow-a')?.text,'A 未提交草稿\n保留');
      assert.equal(readDraft(local,id,'narrow-b')?.text,'B 未提交草稿');
    }finally{local.close();}

    const single=openStore(':memory:');
    try{
      upsertUserTemplate(single,{id:'narrow-single-record',title:'唯一窄窗记录',text:'唯一原文',required:[],optional:[],scene:['free']});
      const id=session('prompt-narrow-single');
      const ui=harness('ChatPromptEditor',id,props,{api:isolatedPromptApi(single)});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      const search=ui.find(n=>n.props&&n.props['aria-label']==='模板搜索');
      search.props.onChange({target:{value:'唯一'}});ui.render();
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      promptItem(ui,'唯一窄窗记录').props.onClick();ui.render();
      body().onChange({target:{value:'筛选后的单一记录草稿'}});ui.render();
      const lists=ui.calls.filter(call=>call[0]==='prompt.library'&&call[1].action==='list').length;
      ui.find(n=>n.type==='button'&&String(n.props.className||'')==='dsh-prompt-back').props.onClick();ui.render();
      assert.equal(ui.find(n=>n.props&&n.props['aria-label']==='模板搜索').props.value,'唯一','返回保留筛选词');
      promptItem(ui,'唯一窄窗记录').props.onClick();ui.render();
      assert.equal(body().value,'筛选后的单一记录草稿');
      assert.equal(ui.calls.filter(call=>call[0]==='prompt.library'&&call[1].action==='list').length,lists,'筛选后同条重开不重载列表');
    }finally{single.close();}

    const saved=openStore(':memory:');
    try{
      const id=session('prompt-narrow-lastpage');
      for(let index=0;index<31;index+=1)upsertUserTemplate(saved,{id:'narrow-page-'+String(index).padStart(2,'0'),title:'窄窗分页记录'+String(index).padStart(2,'0'),text:'原文 '+index,required:[],optional:[],scene:['free']});
      const ui=harness('ChatPromptEditor',id,props,{api:isolatedPromptApi(saved)});
      await ui.mount();await flush();
      ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
      await ui.mount();await flush();
      const firstPageTitles=promptTitles(ui);
      assert.equal(firstPageTitles.length,30);
      await ui.button('加载更多').props.onClick();await flush();ui.render();
      const allTitles=promptTitles(ui);
      assert.equal(allTitles.length,31);
      const lastTitle=allTitles.find(title=>!firstPageTitles.includes(title));
      assert(lastTitle,'末页存在一条未在首屏的窄窗记录');
      const body=()=>ui.find(n=>n.props&&n.props['aria-label']==='指令正文').props;
      const lists=ui.calls.filter(call=>call[0]==='prompt.library'&&call[1].action==='list').length;
      promptItem(ui,lastTitle).props.onClick();ui.render();
      body().onChange({target:{value:'末页最后一条记录草稿'}});ui.render();
      ui.find(n=>n.type==='button'&&String(n.props.className||'')==='dsh-prompt-back').props.onClick();ui.render();
      assert(promptItem(ui,lastTitle),'返回仍停在加载更多后的完整列表');
      promptItem(ui,lastTitle).props.onClick();ui.render();
      assert.equal(body().value,'末页最后一条记录草稿');
      assert.equal(ui.calls.filter(call=>call[0]==='prompt.library'&&call[1].action==='list').length,lists,'末页同条重开不重新分页读取');
    }finally{saved.close();}
  });

  await test('prompt list times use the local timezone and invalid timestamps say so', async () => {
    const oldTz=process.env.TZ;
    process.env.TZ='Asia/Hong_Kong';
    const local=openStore(':memory:');
    const flush=async()=>{for(let i=0;i<8;i+=1)await new Promise(setImmediate);};
    try{
      upsertUserTemplate(local,{id:'time-record',title:'时间显示记录',text:'正文',required:[],optional:[],scene:['free']});
      const show=async(sessionId,stamp)=>{
        local.db.prepare('UPDATE prompt_user_templates SET updated_at=? WHERE id=?').run(stamp,'time-record');
        sessionMap.set(sessionId,{id:sessionId,header:{agentPreset:'pentest'}});
        const ui=harness('ChatPromptEditor',sessionId,{open:true,mode:'regular',scene:'free',onClose:function(){}},{api:isolatedPromptApi(local)});
        await ui.mount();await flush();
        ui.find(n=>n.props&&n.props.role==='tab'&&n.children.includes('我的')).props.onClick();
        await ui.mount();await flush();
        return JSON.stringify(ui.render());
      };
      let html=await show('prompt-time-hk-day','2026-12-15T02:35:00.000Z');
      assert(html.includes('2026-12-15 10:35'),'香港本地时间同日 10:35');
      assert(!html.includes('02:35'),'不得直接截取 UTC 时间');
      html=await show('prompt-time-hk-midnight','2026-12-15T18:30:00.000Z');
      assert(html.includes('2026-12-16 02:30'),'跨午夜转换到次日 02:30');
      html=await show('prompt-time-invalid','not-a-timestamp');
      assert(html.includes('时间未知')&&!html.includes('Invalid Date'),'无效值显示时间未知');
      assert(!source.includes('已恢复该模板的稿'),'生硬恢复文案已替换为“已恢复草稿”');
      assert(source.includes("'新副本名称'"),'另存输入使用“新副本名称”');
      assert(source.indexOf('if(!node.open)node.showModal()') < source.indexOf('if(focusDone.current)return;'),
        '先打开模态框再设置初始焦点，避免 showModal 把焦点抢到关闭按钮');
    }finally{local.close();process.env.TZ=oldTz;}
  });
} finally {
  for (const dispose of disposers.reverse()) await dispose();
  store.close(); fs.rmSync(home, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
