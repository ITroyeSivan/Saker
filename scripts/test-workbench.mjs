import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { openStore, registerFinding, updateFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js'
import { startTaskPolicy, taskPolicyStatus, updateTaskProgress, archiveTaskRound, setTaskActionLimits, finishTaskOnTurnEnd } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { workbenchQuery, workbenchCommand } from '../plugins/dsh-redteam-results/lib/workbench.js'
import { createWorkItem } from '../plugins/dsh-redteam-results/lib/role-orchestration.js'
import { ensureRoundScope } from '../plugins/dsh-redteam-results/lib/round-attribution.js'

const store = openStore(':memory:')
const ctx = {
  agents: { get: () => null },
  sessions: { get: () => null },
  tools: { schemas: () => [{ name: 'redteam_execution', description: 'execute' }, { name: 'saker_role', description: 'role' }] },
}
const currentRoundContext = (rootId, generation) => {
  const policy = taskPolicyStatus(store, rootId).policy
  return { rootId, sessionId: rootId, generation,
    roundId: `${rootId}:${Number(policy.startedAt)}`, startedAt: Number(policy.startedAt) }
}
try {
  startTaskPolicy(store, 'root-workbench', {
    mode: 'regular', target: 'https://app.workbench.test', question: '检查导出权限', budget: { toolCalls: 30, modelCalls: 10, workers: 1 },
  })
  saveTaskContext(store, 'root-workbench', {
    assets: [{ id: 'asset-1', url: 'https://app.workbench.test', inScope: true, reachable: true }],
    requests: [{ id: 'req-1', revision: 'r1', endpoint: 'https://app.workbench.test/api/export', authContext: 'account-a', kind: 'api' }],
    checks: [], methods: [], maxSupplementAttempts: 2,
  })
  store.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)').run('root-workbench', 'receipt-asset',
    JSON.stringify({ requestId: 'req-1', request: 'GET https://app.workbench.test/api/export HTTP/1.1', status: 200,
      completedAt: '2026-01-01T00:00:00.000Z', outcome: 'response', integrityValid: true }))
  store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)').run(
    'root-workbench', 'material-1', 'local:fixture.har', 'fixture-digest',
    JSON.stringify({ id: 'material-1', name: 'fixture.har', bytes: 128, summary: { format: 'har' } }))
  registerFinding(store, 'root-workbench', 'pentest', {
    title: '导出记录可能跨账号', severity: 'high', summary: '正常请求显示对象归属可疑。',
    target: 'https://app.workbench.test', status: 'pending',
  })
  createWorkItem(store, 'root-workbench', {
    question: '比较两个账号导出记录的归属', target: 'https://app.workbench.test', assetIds: ['asset-1'],
    successCriterion: '有正常对照与跨账号差异。', falsifier: '共享对象或空响应能解释差异。',
  })

  let failed = 0
  const test = async (name, fn) => { try { await fn(); console.log('ok   ' + name) } catch (error) { failed++; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) } }

  await test('dashboard, roots, findings, assets and exploration read the same store', async () => {
    const dashboard = workbenchQuery(ctx, store, { kind: 'dashboard.summary' })
    assert.equal(dashboard.data.roots, 1)
    assert.equal(dashboard.data.pending, 1)
    assert.equal(dashboard.data.runningRoots, 1, 'running KPI follows business state, not only control state')
    assert.equal(dashboard.data.runningRoots <= dashboard.data.roots, true)
    const roots = workbenchQuery(ctx, store, { kind: 'roots.list', page: { limit: 20 } })
    assert.equal(roots.data.length, 1)
    assert.equal(roots.data[0].rootId, 'root-workbench')
    assert.equal(roots.data[0].outcomeSummary.pending, 1)
    const detail = workbenchQuery(ctx, store, { kind: 'roots.detail', context: { rootId: 'root-workbench' } })
    assert.equal(detail.data.root.rootId, 'root-workbench')
    assert.equal(detail.data.findings.length, 1)
    assert.equal(detail.data.context.assets, 1)
    const findings = workbenchQuery(ctx, store, { kind: 'findings.list', context: { rootId: 'root-workbench' } })
    assert.equal(findings.data.length, 1)
    assert.equal(findings.data[0].verificationState, 'needs-recheck')
    const assets = workbenchQuery(ctx, store, { kind: 'assets.list', context: { rootId: 'root-workbench' } })
    assert.equal(assets.data.some(row => row.kind === 'asset' && row.id === 'asset-1'), true)
    assert.equal(assets.data.find(row => row.kind === 'asset' && row.id === 'asset-1').relatedReceipts[0].id, 'receipt-asset')
    const globalAssets = workbenchQuery(ctx, store, { kind: 'assets.list', context: {}, page: { limit: 500 } })
    assert.equal(globalAssets.data.some(row => row.kind === 'material' && row.id === 'material-1'), true,
      'global assets/material view must include saved materials')
    const searchedMaterials = workbenchQuery(ctx, store, { kind: 'assets.list', context: {}, text: 'fixture.har', page: { limit: 500 } })
    assert.equal(searchedMaterials.data.some(row => row.kind === 'material' && row.id === 'material-1'), true,
      'global assets/material search must match the material file name')
    const graph = workbenchQuery(ctx, store, { kind: 'exploration.graph', context: { rootId: 'root-workbench' } })
    assert.equal(graph.data[0].nodes.some(node => node.kind === 'work'), true)
  })

  await test('a legacy finding with no round mapping is reported, not counted as current round', async () => {
    registerFinding(store, 'root-legacy-unmapped', 'pentest', {
      title: '旧记录没有轮次归属', severity: 'medium', summary: '先于任务策略写入。',
      target: 'https://legacy.example.test/path', status: 'pending',
    })
    startTaskPolicy(store, 'root-legacy-unmapped', {
      mode: 'regular', target: 'https://legacy.example.test', question: '旧记录归属', budget: { toolCalls: 5, modelCalls: 1, workers: 0 },
    })
    const legacyPolicy = taskPolicyStatus(store, 'root-legacy-unmapped').policy
    ensureRoundScope(store, 'root-legacy-unmapped', {
      policy: legacyPolicy, startedAt: Number(legacyPolicy.startedAt), current: true, generation: 1,
      state: 'current', source: 'current-policy', label: legacyPolicy.target,
    })
    const roots = workbenchQuery(ctx, store, { kind: 'roots.list', page: { limit: 20 } })
    const row = roots.data.find(item => item.rootId === 'root-legacy-unmapped')
    assert.equal(row.outcomeSummary.pending, 0)
    assert.equal(row.outcomeSummary.total, 0)
    assert.equal(row.unattributedFindings, 1)
    const detail = workbenchQuery(ctx, store, { kind: 'roots.detail', context: { rootId: 'root-legacy-unmapped' } })
    assert.equal(detail.data.findings.length, 0)
    assert.equal(detail.data.root.unattributedFindings, 1)
    const taskLevel = workbenchQuery(ctx, store, { kind: 'findings.list',
      context: { rootId: 'root-legacy-unmapped', taskLevel: true } })
    assert.equal(taskLevel.data.length, 1)
    assert.equal(taskLevel.data[0].roundId, '')
  })

  await test('material cursor anchors the composite root and id after an insert', async () => {
    startTaskPolicy(store, 'root-material-cursor', {
      mode: 'regular', target: 'https://material-cursor.test', budget: { workers: 0 },
    })
    for (let index = 0; index < 25; index += 1) {
      const id = 'cursor-material-' + index
      store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)').run(
        'root-material-cursor', id, 'local:' + id, 'digest-' + index,
        JSON.stringify({ id, name: 'cursor-material-' + index + '.txt', summary: { format: 'text' } }))
    }
    const first = workbenchQuery(ctx, store, {
      kind: 'assets.list', context: {}, filter: { text: 'cursor-material' }, page: { limit: 20 },
    })
    const anchor = first.data.at(-1)
    assert.equal(first.data.length, 20)
    store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)').run(
      'root-material-cursor', 'cursor-material-new', 'local:cursor-material-new', 'digest-new',
      JSON.stringify({ id: 'cursor-material-new', name: 'cursor-material-new.txt', summary: { format: 'text' } }))
    const stale = workbenchQuery(ctx, store, {
      kind: 'assets.list', context: {}, filter: { text: 'cursor-material' },
      page: { limit: 20, cursor: first.page.nextCursor },
    })
    assert.equal(stale.stale, true)
    assert.equal(stale.data.some(row => row.id === anchor.id), true,
      'an anchored material remains visible after a newer material is inserted')
  })

  await test('project target directory and historical rounds stay explicit and read-only', async () => {
    store.db.prepare(`INSERT INTO saker_business_roots(root_id,host_root_session,project_key,task_kind,created_at,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(root_id) DO UPDATE SET project_key=excluded.project_key`)
      .run('root-workbench', 'root-workbench', 'project-a', 'regular', 1, Date.now())
    ensureRoundScope(store, 'root-workbench', {
      policy: taskPolicyStatus(store, 'root-workbench').policy,
      startedAt: taskPolicyStatus(store, 'root-workbench').policy.startedAt,
      generation: 1, projectKey: 'project-a', targetId: 'https://app.workbench.test',
      targetKey: 'https://app.workbench.test', environmentId: 'fixture', label: 'https://app.workbench.test',
      state: 'current', source: 'fixture',
    })
    startTaskPolicy(store, 'root-unfiled', { mode: 'regular', target: 'https://unfiled.test', budget: { workers: 0 } })
    const dashboard = workbenchQuery(ctx, store, { kind: 'dashboard.summary' })
    assert.equal(dashboard.data.targets >= 1, true, 'target count comes from explicit project+target links')
    assert.equal(dashboard.data.unfiledRounds >= 1, true, 'missing project or target is unfiled')
    const project = dashboard.data.directory.projects.find(row => row.projectKey === 'project-a')
    const target = project.targets.find(row => row.targetKey === 'https://app.workbench.test')
    assert.ok(target, 'exact target link is visible')
    const targetContext = { projectKey: project.projectKey, targetKey: target.targetKey,
      targetId: target.targetId, environmentId: target.environmentId }
    const targetSummary = workbenchQuery(ctx, store, { kind: 'directory.target',
      context: { ...targetContext, tab: 'summary' } })
    assert.equal(targetSummary.data.counts.rounds, 1)
    assert.equal(targetSummary.data.counts.assets, 3)
    assert.equal(targetSummary.data.counts.findings, 1)
    const targetRounds = workbenchQuery(ctx, store, { kind: 'directory.target',
      context: { ...targetContext, tab: 'rounds' }, page: { limit: 50 } })
    assert.equal(targetRounds.data.some(row => row.rootId === 'root-workbench'), true)
    const targetAssets = workbenchQuery(ctx, store, { kind: 'directory.target',
      context: { ...targetContext, tab: 'assets' }, page: { limit: 50 } })
    assert.equal(targetAssets.data.some(row => row.kind === 'asset' && row.id === 'asset-1'), true)
    const targetFindings = workbenchQuery(ctx, store, { kind: 'directory.target',
      context: { ...targetContext, tab: 'findings' }, page: { limit: 50 } })
    assert.equal(targetFindings.data.some(row => row.sessionId === 'root-workbench'), true)

    startTaskPolicy(store, 'root-history', { mode: 'regular', target: 'https://app.workbench.test', question: '历史轮次快照', budget: { workers: 0 } })
    store.db.prepare(`INSERT INTO saker_business_roots(root_id,host_root_session,project_key,task_kind,created_at,updated_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(root_id) DO UPDATE SET project_key=excluded.project_key`)
      .run('root-history', 'root-history', 'project-a', 'regular', 1, Date.now())
    const policy = JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get('root-history').record)
    const startedAt = Number(policy.startedAt)
    ensureRoundScope(store, 'root-history', {
      policy, startedAt, generation: 1, projectKey: 'project-a',
      targetId: 'https://app.workbench.test', targetKey: 'https://app.workbench.test',
      environmentId: '', label: 'https://app.workbench.test', state: 'archived', source: 'fixture',
    })
    store.db.prepare('INSERT OR REPLACE INTO task_rounds(session_id,started_at,record) VALUES(?,?,?)')
      .run('root-history', startedAt, JSON.stringify({ ...policy, endedAt: startedAt + 1000, source: 'desktop-user' }))
    store.db.prepare('DELETE FROM task_policy WHERE session_id=?').run('root-history')
    const roundId = `root-history:${startedAt}`
    const rounds = workbenchQuery(ctx, store, { kind: 'roots.list', filter: { history: 'all' }, page: { limit: 100 } })
    const archived = rounds.data.find(row => row.roundId === roundId)
    assert.ok(archived && archived.archived, 'archived round is addressable by roundId')
    const historical = workbenchQuery(ctx, store, { kind: 'roots.detail', context: { rootId: 'root-history', roundId } })
    assert.equal(historical.data.historical, true)
    assert.equal(historical.data.round.roundId, roundId)
    assert.equal(historical.data.canActions.pause, false)
    assert.equal(historical.data.canActions.stop, false)
  })

  await test('queries include methods, roles and capability inventory without starting a model', async () => {
    const methods = workbenchQuery(ctx, store, { kind: 'methods.list', context: { rootId: 'root-workbench' } })
    const workflowIds = new Set(methods.data.map(row => row.methodId))
    for (const id of ['web-default', 'api-auth-review', 'nday-default', 'patch-review']) {
      assert.equal(workflowIds.has(id), true, `methods.list must expose the primary workflow ${id}`)
    }
    assert.equal(workflowIds.has('code-review'), false, 'legacy workflows stay out of the primary directory')
    const roles = workbenchQuery(ctx, store, { kind: 'roles.list', context: { rootId: 'root-workbench' } })
    assert.equal(Array.isArray(roles.data), true)
    const capabilities = workbenchQuery(ctx, store, { kind: 'capabilities.list', context: { rootId: 'root-workbench' } })
    assert.equal(capabilities.data.some(row => row.name === 'redteam_execution'), true)
    const diagnostics = workbenchQuery(ctx, store, { kind: 'diagnostics.status' })
    assert.equal(diagnostics.ok, true)
    assert.equal(diagnostics.data.plugin.name, '@dsh-external/dsh-redteam-results')
    const clientDigest = createHash('sha256').update(readFileSync(
      new URL('../plugins/dsh-redteam-results/lib/client.js', import.meta.url))).digest('hex')
    assert.equal(diagnostics.data.clientDigest, clientDigest, 'diagnostics hash raw client.js bytes')
  })

  await test('turn-ended rounds expose no active pause or stop actions', () => {
    startTaskPolicy(store, 'root-turn-ended', {
      mode: 'regular', target: 'https://app.workbench.test', question: '回合结束后不显示运行按钮',
      budget: { toolCalls: 5, modelCalls: 2, workers: 0 },
    })
    finishTaskOnTurnEnd(store, 'root-turn-ended')
    const rows = workbenchQuery(ctx, store, { kind: 'roots.list', filter: { history: 'all' }, page: { limit: 100 } })
    const row = rows.data.find(item => item.rootId === 'root-turn-ended')
    assert(row, 'turn-ended fixture must be listed')
    assert.equal(row.businessState, 'turn-ended')
    assert.equal(row.controlState, 'turn-ended')
    assert.equal(row.canActions.pause, false)
    assert.equal(row.canActions.stop, false)
  })

  await test('a tool-budget stop exposes no blocked-resume or stop action', () => {
    startTaskPolicy(store, 'root-tool-budget', {
      mode: 'regular', target: 'https://app.workbench.test', question: '工具额度耗尽',
      budget: { toolCalls: 1, modelCalls: 2, workers: 0 },
    })
    const policy = taskPolicyStatus(store, 'root-tool-budget').policy
    store.db.prepare('UPDATE task_policy SET record=? WHERE session_id=?')
      .run(JSON.stringify({ ...policy, used: { ...(policy.used || {}), toolCalls: 1 } }), 'root-tool-budget')
    const rows = workbenchQuery(ctx, store, { kind: 'roots.list', filter: { history: 'all' }, page: { limit: 100 } })
    const row = rows.data.find(item => item.rootId === 'root-tool-budget')
    assert.equal(row.reason, 'tool_budget_exhausted')
    assert.equal(row.canActions.resume, false)
    assert.equal(row.canActions.stop, false)
    assert.equal(row.canActions.continue, true)
    const detail = workbenchQuery(ctx, store, { kind: 'roots.detail', context: { rootId: 'root-tool-budget' } })
    assert.equal(detail.data.canActions.resume, false)
    assert.equal(detail.data.canActions.stop, false)
  })

  await test('commands are idempotent and pause/resume never resets the task policy', async () => {
    const commandId = 'cmd-workbench-pause-1'
    const resumeContext = currentRoundContext('root-workbench', 1)
    const paused = await workbenchCommand(ctx, store, { commandId, kind: 'root.pause', context: resumeContext, payload: { reason: 'test' } })
    assert.equal(paused.ok, true)
    assert.equal(taskPolicyStatus(store, 'root-workbench').phase, 'waiting-info')
    const duplicate = await workbenchCommand(ctx, store, { commandId, kind: 'root.pause', context: resumeContext, payload: { reason: 'test' } })
    assert.equal(duplicate.duplicate, true)
    const resumed = await workbenchCommand(ctx, store, { commandId: 'cmd-workbench-resume-1', kind: 'root.resume', context: resumeContext, payload: {} })
    assert.equal(resumed.ok, true)
    const policy = taskPolicyStatus(store, 'root-workbench').policy
    assert.equal(policy.budget.toolCalls, 30)
    assert.equal(policy.used.toolCalls, 0)
  })

  await test('work.propose, work.guidance, scoped stop and role.define write real records', async () => {
    const proposed = await workbenchCommand(ctx, store, { kind: 'work.propose', context: { rootId: 'root-workbench' },
      payload: { question: '检查导出接口是否允许跨账号读取', target: 'https://app.workbench.test', assetIds: ['asset-1'],
        successCriterion: '有对照与差异。', falsifier: '共享对象能解释差异。' } })
    assert.equal(proposed.result.workId.startsWith('work-'), true)
    const guidance = await workbenchCommand(ctx, store, { kind: 'work.guidance', context: { rootId: 'root-workbench' },
      payload: { workRef: { id: proposed.result.workId }, instruction: '先确认 B 账号是否可登录' } })
    assert.equal(guidance.result.effectiveFrom, 'next-action')
    const stopped = await workbenchCommand(ctx, store, { kind: 'scope.stop', context: currentRoundContext('root-workbench', 1),
      payload: { scopeKind: 'work', scopeId: proposed.result.workId, reason: 'test stop' } })
    assert.equal(stopped.result.controlState, 'stopped')
    const role = await workbenchCommand(ctx, store, { kind: 'role.define', context: { rootId: 'root-workbench' },
      payload: { title: '差异分析员', objective: '判断差异是否来自对象归属。', responsibilities: '读取正常与测试响应。',
        deliverable: '结论、依据和反证。' } })
    assert.equal(role.result.version, 1)
    const again = await workbenchCommand(ctx, store, { kind: 'role.define', context: { rootId: 'root-workbench' },
      payload: { title: '差异分析员', objective: '判断差异是否来自对象归属。', responsibilities: '读取正常与测试响应。',
        deliverable: '结论、依据和反证。' } })
    assert.equal(again.result.version, 1)
    const personal = await workbenchCommand(ctx, store, { kind: 'role.define', context: { rootId: '' },
      payload: { title: '个人复核员', objective: '只读复核已有证据。', responsibilities: '读取原件并给出反证。',
        deliverable: '结论与依据。' } })
    assert.equal(personal.result.role.scope, 'global')
    assert.equal(personal.result.roleId.startsWith('role-'), true)
  })

  await test('an explicitly continued stopped root advances the generation without resetting its limits', async () => {
    const current = taskPolicyStatus(store, 'root-workbench').policy
    const stopped = await workbenchCommand(ctx, store, { kind: 'scope.stop', context: currentRoundContext('root-workbench', 1),
      payload: { scopeKind: 'root', reason: 'test stop before continue' } })
    assert.equal(stopped.ok, true)
    const continued = await workbenchCommand(ctx, store, { kind: 'root.continue', context: currentRoundContext('root-workbench', 1),
      payload: { reason: 'explicit continue' } })
    assert.equal(continued.result.generation, 2)
    assert.equal(continued.result.policy.budget.toolCalls, current.budget.toolCalls)
    assert.equal(continued.result.policy.cancelled, false)
  })

  await test('role.resume goes through the role runtime admission instead of starting a new budget', async () => {
    let called = 0
    const resumed = await workbenchCommand(ctx, store, { kind: 'role.resume', context: { rootId: 'root-workbench' }, payload: { reason: 'queued work resumed' } }, {
      agentFor: () => ({ session: { id: 'root-workbench' } }),
      roleRuntime: { resumeQueued: async () => { called += 1; return { ok: true, resumed: true, childId: 'child-resumed' } } },
    })
    assert.equal(called, 1)
    assert.equal(resumed.result.resumed, true)
  })

  await test('two windows submitting the same commandId join one execution', async () => {
    let called = 0
    let release
    const gate = new Promise(resolve => { release = resolve })
    const services = {
      agentFor: () => ({ session: { id: 'root-workbench' } }),
      roleRuntime: {
        resumeQueued: async () => {
          called += 1
          await gate
          return { ok: true, resumed: true, childId: 'child-shared-command' }
        },
      },
    }
    const command = {
      commandId: 'cmd-shared-command',
      kind: 'role.resume',
      context: { rootId: 'root-workbench' },
      payload: { reason: 'two windows share one command' },
    }
    const first = workbenchCommand(ctx, store, command, services)
    const second = workbenchCommand(ctx, store, command, services)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(called, 1, 'the first window must own the only side effect')
    release()
    const [a, b] = await Promise.all([first, second])
    assert.equal(a.result.resumed, true)
    assert.equal(b.result.resumed, true)
    assert.equal(a.commandId, 'cmd-shared-command')
    assert.equal(b.commandId, 'cmd-shared-command')
    assert.equal(called, 1, 'the second window must join the in-flight result')
  })

  await test('P7: a command replay cannot change definition ownership', async () => {
    const commandId = 'p7-owner-bound-command'
    const method = {
      title: '属主绑定复核', applicability: '验证命令身份', guidance: '同一 commandId 不跨属主重放',
      completion: '只写入个人库一次', tags: ['p7'], modules: [], knowledge: [],
    }
    const first = await workbenchCommand(ctx, store, {
      commandId, kind: 'analysisMethod.save',
      context: { rootId: '', sessionId: '', ownerKey: 'personal' }, payload: { method },
    })
    assert.equal(first.ok, true)
    await assert.rejects(() => workbenchCommand(ctx, store, {
      commandId, kind: 'analysisMethod.save',
      context: { rootId: '', sessionId: '', ownerKey: 'session:other' }, payload: { method },
    }), error => error.code === 'command-conflict')
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM saker_analysis_method_versions WHERE owner_key='personal' AND title=?").get(method.title).n, 1)
  })

  await test('P6: method.save without a task writes the personal library and creates no selection', async () => {
    const definition = {
      title: '无任务个人流程', description: '不启动任务即可保存', mode: 'pentest',
      nodes: [
        { id: 'look', title: '读取', instruction: '读取已保存材料。', tools: [], output: '观察' },
        { id: 'judge', title: '判断', instruction: '给出证据边界。', tools: [], output: '结论' },
        { id: 'record', title: '记录', instruction: '保存结论与缺口。', tools: [], output: '记录' },
      ],
    }
    const saved = await workbenchCommand(ctx, store, {
      commandId: 'p6-no-root-method-save', kind: 'method.save', context: { rootId: '', sessionId: '' },
      payload: { destination: 'personal', definition },
    })
    assert.equal(saved.ok, true)
    assert.ok(saved.result.definitionRef.methodId)
    const personal = store.db.prepare('SELECT version FROM saker_workflow_definitions WHERE id=?').get(saved.result.definitionRef.methodId)
    assert.equal(personal.version, '1')
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM saker_workflow_selection WHERE session_id=?').get('').n, 0)
  })

  await test('T01: target pages read only their own round-scoped objects and environments', async () => {
    const rootId = 'root-t01'
    const projectA = 'project-t01-a'
    const projectB = 'project-t01-b'
    const targetA = 'https://t01-a.example'
    const targetB = 'https://t01-b.example'
    const start = (commandId, projectKey, target, environmentId) => workbenchCommand(ctx, store, {
      commandId, kind: 'root.start',
      context: { rootId, sessionId: rootId, projectKey, targetId: target, environmentId },
      payload: { goal: 'T01 ' + environmentId, target },
    })
    const stop = (commandId, generation, scopeKind = 'root', scopeId = '') => workbenchCommand(ctx, store, {
      commandId, kind: 'scope.stop', context: currentRoundContext(rootId, generation),
      payload: { scopeKind, scopeId, reason: 'T01 fixture' },
    })
    const continueRound = (commandId, generation) => workbenchCommand(ctx, store, {
      commandId, kind: 'root.continue', context: currentRoundContext(rootId, generation),
      payload: { reason: 'T01 next round' },
    })
    const addMaterial = (id, name, digest = 'digest-' + id) => store.db.prepare(
      'INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
      .run(rootId, id, 'local:' + id, digest, JSON.stringify({ id, name }))

    await start('t01-a1', projectA, targetA, 'dev')
    saveTaskContext(store, rootId, {
      assets: [{ id: 'asset-shared', url: targetA + '/v1' }],
      requests: [{ id: 'request-a1', revision: 'r1', endpoint: targetA + '/api/a1', authContext: 'fixture' }],
      checks: [], methods: [],
    })
    const sharedFinding = registerFinding(store, rootId, 'pentest', {
      title: 'A1 finding', target: targetA, status: 'pending', poc: 'A1 poc', impact: 'A1 impact',
    })
    addMaterial('material-shared', 'a1.txt', 'digest-a1')
    await stop('t01-stop-1', 1)
    await continueRound('t01-continue-1', 1)

    saveTaskContext(store, rootId, {
      assets: [{ id: 'asset-shared', url: targetA + '/v2' }],
      requests: [{ id: 'request-a2', revision: 'r1', endpoint: targetA + '/api/a2', authContext: 'fixture' }],
      checks: [], methods: [],
    })
    updateFinding(store, rootId, 'pentest', sharedFinding.id, { title: 'A2 finding', poc: 'A2 poc', impact: 'A2 impact' })
    store.db.prepare('UPDATE business_materials SET digest=?,record=? WHERE session_id=? AND id=?')
      .run('digest-a2', JSON.stringify({ id: 'material-shared', name: 'a2.txt' }), rootId, 'material-shared')
    await stop('t01-stop-2', 2)
    await continueRound('t01-continue-2', 2)
    const policyBeforeUnauthorizedBind = taskPolicyStatus(store, rootId).policy
    await assert.rejects(() => workbenchCommand(ctx, store, {
      commandId: 't01-bind-unauthorized', kind: 'directory.round.bind',
      context: currentRoundContext(rootId, 3),
      payload: { projectKey: projectA, targetId: 'https://unauthorized.example',
        target: 'https://unauthorized.example', targetLabel: 'https://unauthorized.example', environmentId: 'dev' },
    }), error => error.code === 'SCOPE_CHANGE_REQUIRES_SETTINGS')
    assert.deepEqual(taskPolicyStatus(store, rootId).policy, policyBeforeUnauthorizedBind,
      'directory assignment must never authorize a new target')
    setTaskActionLimits(store, rootId, { target: targetB }, 'desktop-user')
    await workbenchCommand(ctx, store, {
      commandId: 't01-bind-b', kind: 'directory.round.bind',
      context: currentRoundContext(rootId, 3),
      payload: { projectKey: projectB, targetId: targetB, target: targetB, targetLabel: targetB, environmentId: 'prod' },
    })
    saveTaskContext(store, rootId, {
      assets: [{ id: 'asset-b', url: targetB + '/b' }],
      requests: [], checks: [], methods: [],
    })
    registerFinding(store, rootId, 'pentest', { title: 'B finding', target: targetB, status: 'pending' })
    addMaterial('material-b', 'b.txt')

    const stagingRoot = 'root-t01-staging'
    await workbenchCommand(ctx, store, {
      commandId: 't01-staging-start', kind: 'root.start',
      context: { rootId: stagingRoot, sessionId: stagingRoot, projectKey: projectA,
        targetId: targetA, environmentId: 'staging' },
      payload: { goal: 'staging', target: targetA },
    })
    saveTaskContext(store, stagingRoot, {
      assets: [{ id: 'asset-staging', url: targetA + '/staging' }], requests: [], checks: [], methods: [],
    })

    startTaskPolicy(store, 'root-t01-unfiled', { mode: 'regular', target: targetA, budget: { workers: 0 } })
    saveTaskContext(store, 'root-t01-unfiled', {
      assets: [{ id: 'asset-unfiled', url: targetA + '/unfiled' }], requests: [], checks: [], methods: [],
    })

    const history = workbenchQuery(ctx, store, { kind: 'roots.list', filter: { history: 'all' }, page: { limit: 100 } }).data
    const rounds = history.filter(row => row.rootId === rootId).sort((a, b) => a.startedAt - b.startedAt)
    assert.deepEqual(rounds.map(row => [row.generation, row.projectKey]), [[1, projectA], [2, projectA], [3, projectB]])

    const targetContext = { projectKey: projectA, targetKey: targetA, targetId: targetA, environmentId: 'dev' }
    const summary = workbenchQuery(ctx, store, { kind: 'directory.target',
      context: { ...targetContext, tab: 'summary' } }).data
    assert.equal(summary.counts.rounds, 2)
    assert.equal(summary.counts.findings, 2)
    assert.equal(summary.counts.assets, 6)
    const assets = workbenchQuery(ctx, store, { kind: 'directory.target',
      context: { ...targetContext, tab: 'assets' }, page: { limit: 100 } })
    const findings = workbenchQuery(ctx, store, { kind: 'directory.target',
      context: { ...targetContext, tab: 'findings' }, page: { limit: 100 } })
    assert.equal(assets.page.total, summary.counts.assets)
    assert.equal(findings.page.total, summary.counts.findings)
    assert.equal(assets.data.some(row => row.rootId !== rootId), false)
    assert.equal(assets.data.filter(row => row.id === 'asset-shared').length, 2,
      'the same asset id keeps one exact version per round')
    assert.equal(new Set(assets.data.filter(row => row.id === 'asset-shared').map(row => row.objectVersion)).size, 2)
    assert.equal(new Set(assets.data.filter(row => row.id === 'material-shared').map(row => row.objectVersion)).size, 2)
    assert.equal(assets.data.some(row => row.id.startsWith('asset-b')), false, 'B assets never appear on A')
    assert.equal(findings.data.some(row => row.title === 'B finding'), false)
    assert.deepEqual(findings.data.filter(row => row.findingId === sharedFinding.id).map(row => row.title).sort(),
      ['A1 finding', 'A2 finding'])
    const firstRoundId = rounds[0].roundId
    const secondRoundId = rounds[1].roundId
    const firstFindingDetail = workbenchQuery(ctx, store, { kind: 'findings.detail',
      context: { rootId, roundId: firstRoundId, findingId: sharedFinding.id } }).data
    const secondFindingDetail = workbenchQuery(ctx, store, { kind: 'findings.detail',
      context: { rootId, roundId: secondRoundId, findingId: sharedFinding.id } }).data
    assert.equal(firstFindingDetail.title, 'A1 finding')
    assert.equal(firstFindingDetail.poc, 'A1 poc')
    assert.equal(firstFindingDetail.impact, 'A1 impact')
    assert.equal(secondFindingDetail.title, 'A2 finding')
    assert.equal(secondFindingDetail.poc, 'A2 poc')
    assert.equal(secondFindingDetail.impact, 'A2 impact')
    assert.equal(workbenchQuery(ctx, store, { kind: 'evidence.material',
      context: { rootId, roundId: firstRoundId, materialKind: 'file', materialId: 'material-shared' } }).data.name, 'a1.txt')
    assert.equal(workbenchQuery(ctx, store, { kind: 'evidence.material',
      context: { rootId, roundId: secondRoundId, materialKind: 'file', materialId: 'material-shared' } }).data.name, 'a2.txt')
    await assert.rejects(() => workbenchCommand(ctx, store, {
      commandId: 't01-retest-historical', kind: 'work.retest',
      context: { rootId, sessionId: rootId, generation: rounds[0].generation,
        roundId: firstRoundId, startedAt: rounds[0].startedAt },
      payload: { findingRef: { id: sharedFinding.id }, reason: 'historical must stay read-only' },
    }), error => error.code === 'STALE_GENERATION')

    const directory = workbenchQuery(ctx, store, { kind: 'dashboard.summary' }).data.directory
    const sameUrl = directory.projects.find(row => row.projectKey === projectA).targets
      .filter(row => row.targetKey === targetA)
    assert.deepEqual(sameUrl.map(row => row.environmentId).sort(), ['dev', 'staging'])
    const stagingSummary = workbenchQuery(ctx, store, { kind: 'directory.target',
      context: { projectKey: projectA, targetKey: targetA, targetId: targetA, environmentId: 'staging', tab: 'summary' } }).data
    assert.equal(stagingSummary.counts.rounds, 1)
    assert.equal(stagingSummary.counts.assets, 1)

    const unfiledBefore = workbenchQuery(ctx, store, { kind: 'dashboard.summary' }).data.unfiledRounds
    assert.equal(unfiledBefore >= 1, true)
    const unfiledRound = workbenchQuery(ctx, store, { kind: 'roots.list', filter: { unfiled: true }, page: { limit: 100 } })
      .data.find(row => row.rootId === 'root-t01-unfiled')
    await workbenchCommand(ctx, store, {
      commandId: 't01-bind-unfiled', kind: 'directory.round.bind',
      context: currentRoundContext('root-t01-unfiled', 1),
      payload: { projectKey: projectA, targetId: targetA, target: targetA, targetLabel: targetA, environmentId: 'dev' },
    })
    const afterBind = workbenchQuery(ctx, store, { kind: 'directory.target',
      context: { ...targetContext, tab: 'summary' } }).data
    assert.equal(afterBind.counts.assets, summary.counts.assets + 1)
    assert.equal(afterBind.counts.rounds, summary.counts.rounds + 1)
    await workbenchCommand(ctx, store, {
      commandId: 't01-rename-unfiled', kind: 'directory.round.rename',
      context: currentRoundContext('root-t01-unfiled', 1),
      payload: { label: '复核目标 A' },
    })
    const renamed = workbenchQuery(ctx, store, { kind: 'directory.target',
      context: { ...targetContext, tab: 'summary' } }).data
    assert.equal(renamed.label, '复核目标 A')
    assert.equal(renamed.targetId, targetA)
    assert.equal(renamed.counts.assets, afterBind.counts.assets)
    await workbenchCommand(ctx, store, {
      commandId: 't01-pause-renamed', kind: 'root.pause',
      context: currentRoundContext('root-t01-unfiled', 1), payload: { reason: 'fixture pause' },
    })
    let retained = store.db.prepare(`SELECT project_key,target_key,target_id,environment_id,label,
      binding_source,label_source FROM saker_round_scopes WHERE root_id=? AND started_at=?`)
      .get('root-t01-unfiled', taskPolicyStatus(store, 'root-t01-unfiled').policy.startedAt)
    assert.deepEqual({ ...retained }, {
      project_key: projectA, target_key: targetA, target_id: targetA, environment_id: 'dev',
      label: '复核目标 A', binding_source: 'manual', label_source: 'manual',
    })
    await workbenchCommand(ctx, store, {
      commandId: 't01-resume-renamed', kind: 'root.resume',
      context: currentRoundContext('root-t01-unfiled', 1), payload: {},
    })
    const namedRoundId = currentRoundContext('root-t01-unfiled', 1).roundId
    await workbenchCommand(ctx, store, {
      commandId: 't01-stop-renamed', kind: 'scope.stop',
      context: currentRoundContext('root-t01-unfiled', 1), payload: { scopeKind: 'root' },
    })
    await workbenchCommand(ctx, store, {
      commandId: 't01-archive-renamed', kind: 'root.continue',
      context: currentRoundContext('root-t01-unfiled', 1), payload: {},
    })
    const archivedNamed = workbenchQuery(ctx, store, { kind: 'roots.list',
      filter: { history: 'all' }, page: { limit: 100 } }).data
      .find(row => row.roundId === namedRoundId)
    assert.equal(archivedNamed?.projectKey, projectA)
    assert.equal(archivedNamed?.targetId, targetA)
    assert.equal(archivedNamed?.environmentId, 'dev')
    assert.equal(archivedNamed?.targetLabel, '复核目标 A')

    const renameFirstRoot = 'root-t01-rename-first'
    startTaskPolicy(store, renameFirstRoot, { mode: 'regular', target: targetA, budget: { workers: 0 } })
    await workbenchCommand(ctx, store, {
      commandId: 't01-rename-before-bind', kind: 'directory.round.rename',
      context: currentRoundContext(renameFirstRoot, 1), payload: { label: '先改名后归属' },
    })
    let renameFirstScope = store.db.prepare(`SELECT target_key,target_id,label,project_key,
      binding_source,label_source FROM saker_round_scopes WHERE root_id=? AND started_at=?`)
      .get(renameFirstRoot, taskPolicyStatus(store, renameFirstRoot).policy.startedAt)
    assert.equal(renameFirstScope.target_key, targetA)
    assert.equal(renameFirstScope.target_id, targetA)
    assert.equal(renameFirstScope.label, '先改名后归属')
    assert.equal(renameFirstScope.label_source, 'manual')
    await workbenchCommand(ctx, store, {
      commandId: 't01-bind-after-rename', kind: 'directory.round.bind',
      context: currentRoundContext(renameFirstRoot, 1),
      payload: { projectKey: projectA, targetId: targetA, target: targetA,
        targetLabel: '先改名后归属', environmentId: 'dev' },
    })
    renameFirstScope = store.db.prepare(`SELECT target_key,target_id,label,project_key,
      binding_source,label_source FROM saker_round_scopes WHERE root_id=? AND started_at=?`)
      .get(renameFirstRoot, taskPolicyStatus(store, renameFirstRoot).policy.startedAt)
    assert.equal(renameFirstScope.project_key, projectA)
    assert.equal(renameFirstScope.target_key, targetA)
    assert.equal(renameFirstScope.target_id, targetA)
    assert.equal(renameFirstScope.label, '先改名后归属')
    assert.equal(renameFirstScope.binding_source, 'manual')
    assert.equal(renameFirstScope.label_source, 'manual')
  })

  await test('F13 unfiled attribution stays visible after the round is archived', async () => {
    const rootId = 'root-f13-archived-unfiled'
    startTaskPolicy(store, rootId, { mode: 'regular', question: '未归属且已归档样例', budget: { workers: 0 } })
    updateTaskProgress(store, rootId, { cancelled: true })
    archiveTaskRound(store, rootId, 'desktop-user', Date.now() + 10)
    const rows = workbenchQuery(ctx, store, {
      kind: 'roots.list', filter: { history: 'all', unfiled: true }, page: { limit: 100 },
    }).data
    const archived = rows.find(row => row.rootId === rootId)
    assert(archived, 'the unassigned round must remain reachable through the unassigned filter')
    assert.equal(archived.archived, true)
    assert.equal(archived.projectKey || '', '')
    const attributed = workbenchQuery(ctx, store, {
      kind: 'roots.list', filter: { history: 'all' }, page: { limit: 100 },
    }).data.filter(row => row.rootId === rootId)
    assert.equal(attributed.length, 1, 'archive state and attribution must remain independent dimensions')
  })

  await test('T02: stale controls reject before state, billing or instance changes', async () => {
    const rootId = 'root-t02'
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://t02.example', budget: { toolCalls: 20 } })
    startTaskPolicy(store, 'root-t02-other', { mode: 'regular', target: 'https://t02-other.example', budget: { toolCalls: 1 } })
    const base = { rootId, sessionId: rootId }
    const calls = []
    const agent = { session: { id: rootId } }
    const services = {
      agentFor: id => id === rootId ? agent : null,
      roleRuntime: { stop: async (seenAgent, input) => { calls.push({ seenAgent, input }); return { ok: true } } },
    }
    const stop = (commandId, generation) => workbenchCommand(ctx, store, {
      commandId, kind: 'scope.stop', context: currentRoundContext(rootId, generation), payload: { scopeKind: 'root' },
    }, services)
    const continueRound = (commandId, generation) => workbenchCommand(ctx, store, {
      commandId, kind: 'root.continue', context: currentRoundContext(rootId, generation), payload: {},
    }, services)
    const firstRound = currentRoundContext(rootId, 1)
    await stop('t02-stop-1', 1)
    const continued = await continueRound('t02-continue-1', 1)
    assert.equal(continued.result.generation, 2)
    calls.length = 0
    const replay = await workbenchCommand(ctx, store, {
      commandId: 't02-continue-1', kind: 'root.continue', context: firstRound, payload: {},
    }, services)
    assert.equal(replay.duplicate, true)
    assert.equal(replay.result.generation, 2)
    const before = taskPolicyStatus(store, rootId).policy
    const businessSnapshot = () => ({
      policy: taskPolicyStatus(store, rootId).policy,
      events: store.db.prepare('SELECT COUNT(*) AS n FROM task_policy_events WHERE session_id=?').get(rootId).n,
      scopes: store.db.prepare('SELECT * FROM saker_round_scopes WHERE root_id=? ORDER BY started_at').all(rootId),
      generations: store.db.prepare('SELECT * FROM saker_run_generations WHERE root_id=? ORDER BY generation').all(rootId),
    })

await test('finding notes save, search, conflict and clear without touching the finding', async () => {
  startTaskPolicy(store, 'root-notes', { mode: 'regular', target: 'https://notes.example', budget: { workers: 0 } })
  const finding = registerFinding(store, 'root-notes', 'pentest', { title: 'Note finding', severity: 'medium',
    target: 'https://notes.example', status: 'pending' })
  const policy = taskPolicyStatus(store, 'root-notes').policy
  const round = currentRoundContext('root-notes', policy.generation)
  const findingId = finding.id
  const before = store.db.prepare('SELECT status,severity,updated_at FROM findings WHERE session_id=? AND id=?').get('root-notes', findingId)
  const saved = await workbenchCommand(ctx, store, { kind: 'finding.note.save', commandId: 'note-save-1',
    context: round, payload: { findingRef: { id: findingId }, note: 'unique local note 7301', expectedRevision: 0 } })
  assert.equal(saved.result.note.body, 'unique local note 7301')
  const list = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId: 'root-notes', roundId: round.roundId },
    filter: { text: 'unique local note 7301' } })
  assert.equal(list.data.length, 1)
  assert.equal(list.data[0].note.body, 'unique local note 7301')
  await assert.rejects(() => workbenchCommand(ctx, store, { kind: 'finding.note.save', commandId: 'note-save-2',
    context: round, payload: { findingRef: { id: findingId }, note: 'other window', expectedRevision: 0 } }),
  error => error.code === 'note-conflict')
  await workbenchCommand(ctx, store, { kind: 'finding.note.save', commandId: 'note-save-3',
    context: round, payload: { findingRef: { id: findingId }, note: '', expectedRevision: 1 } })
  const after = store.db.prepare('SELECT status,severity,updated_at FROM findings WHERE session_id=? AND id=?').get('root-notes', findingId)
  assert.deepEqual(after, before)
  const cleared = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId: 'root-notes', roundId: round.roundId },
    filter: { text: 'unique local note 7301' } })
  assert.equal(cleared.data.length, 0)
})
    const beforeRejected = businessSnapshot()
    const secondRound = currentRoundContext(rootId, 2)
    await assert.rejects(() => workbenchCommand(ctx, store, {
      commandId: 't02-pause-stale', kind: 'root.pause', context: firstRound, payload: {},
    }, services), error => error.code === 'STALE_GENERATION' && /轮次已变化/.test(error.message))
    await assert.rejects(() => workbenchCommand(ctx, store, {
      commandId: 't02-pause-wrong-round', kind: 'root.pause',
      context: { ...base, generation: 2, roundId: firstRound.roundId, startedAt: firstRound.startedAt }, payload: {},
    }, services), error => error.code === 'STALE_GENERATION' && /轮次已变化/.test(error.message))
    await assert.rejects(() => workbenchCommand(ctx, store, {
      commandId: 't02-pause-wrong-time', kind: 'root.pause',
      context: { ...secondRound, startedAt: secondRound.startedAt + 1 }, payload: {},
    }, services), error => error.code === 'STALE_GENERATION')
    await assert.rejects(() => workbenchCommand(ctx, store, {
      commandId: 't02-pause-noncanonical-round', kind: 'root.pause',
      context: { ...secondRound, roundId: rootId + ':0' + secondRound.startedAt }, payload: {},
    }, services), error => error.code === 'STALE_GENERATION')
    await assert.rejects(() => workbenchCommand(ctx, store, {
      commandId: 't02-pause-wrong-root', kind: 'root.pause',
      context: { rootId: 'root-t02-other', sessionId: 'root-t02-other', generation: 2,
        roundId: secondRound.roundId, startedAt: secondRound.startedAt }, payload: {},
    }, services), error => error.code === 'STALE_GENERATION')
    await assert.rejects(() => workbenchCommand(ctx, store, {
      commandId: 't02-pause-missing-identity', kind: 'root.pause',
      context: { ...base, generation: 2 }, payload: {},
    }, services), error => error.code === 'STALE_GENERATION')
    assert.deepEqual(businessSnapshot(), beforeRejected,
      'stale controls must not write policy, events, scopes or generation usage')
    assert.equal(calls.length, 0, 'stale controls must not call the host')
    assert.deepEqual(taskPolicyStatus(store, rootId).policy, before)
    await workbenchCommand(ctx, store, {
      commandId: 't02-pause-2', kind: 'root.pause', context: currentRoundContext(rootId, 2), payload: {},
    }, services)
    await assert.rejects(() => workbenchCommand(ctx, store, {
      commandId: 't02-resume-stale', kind: 'root.resume', context: firstRound, payload: {},
    }, services), error => error.code === 'STALE_GENERATION')
    await workbenchCommand(ctx, store, {
      commandId: 't02-resume-2', kind: 'root.resume', context: currentRoundContext(rootId, 2), payload: {},
    }, services)
    await assert.rejects(() => stop('t02-stop-stale', 1), error => error.code === 'STALE_GENERATION')
    assert.equal(calls.length, 0)
    await stop('t02-stop-2', 2)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].seenAgent, agent)
    assert.equal(calls[0].input.generation, 2)
    const stopped = await taskPolicyStatus(store, rootId).policy
    const stopReplay = await stop('t02-stop-2', 2)
    assert.equal(stopReplay.duplicate, true)
    assert.deepEqual(taskPolicyStatus(store, rootId).policy, stopped)
    assert.equal(calls.length, 1)
    await assert.rejects(() => continueRound('t02-continue-stale', 1), error => error.code === 'STALE_GENERATION')
    const third = await continueRound('t02-continue-2', 2)
    assert.equal(third.result.generation, 3)
  })

  await test('all-round history is opt-in and keeps one stable row per archived round', async () => {
    const before = workbenchQuery(ctx, store, { kind: 'roots.list', page: { limit: 100 } })
    const baseArchived = workbenchQuery(ctx, store, { kind: 'roots.list', filter: { history: 'all' }, page: { limit: 100 } })
      .data.filter(row => row.archived).length
    store.db.prepare('INSERT INTO task_rounds(session_id,started_at,record) VALUES(?,?,?)')
      .run('root-workbench', 1_760_000_000_000, JSON.stringify({ question: 'archived round A', target: 'https://app.workbench.test', startedAt: 1_760_000_000_000, endedAt: 1_760_000_030_000 }))
    store.db.prepare('INSERT INTO task_rounds(session_id,started_at,record) VALUES(?,?,?)')
      .run('root-workbench', 1_760_000_100_000, JSON.stringify({ question: 'archived round B', target: 'https://app.workbench.test', startedAt: 1_760_000_100_000, endedAt: 1_760_000_130_000 }))
    assert.equal(workbenchQuery(ctx, store, { kind: 'roots.list', page: { limit: 100 } }).data.length, before.data.length)
    const history = workbenchQuery(ctx, store, { kind: 'roots.list', filter: { history: 'all' }, page: { limit: 100 } })
    const archived = history.data.filter(row => row.archived)
    assert.equal(archived.length, baseArchived + 2)
    assert.equal(new Set(archived.map(row => row.roundId)).size, archived.length)
    assert.deepEqual(archived.filter(row => /archived round/.test(row.title)).map(row => row.title).sort(),
      ['archived round A', 'archived round B'])
  })

  await test('P1: a real current round id stays current while foreign or missing ids fail closed', async () => {
    const current = currentRoundContext('root-workbench', 2)
    const live = workbenchQuery(ctx, store, { kind: 'roots.detail',
      context: { rootId: 'root-workbench', roundId: current.roundId, detailMode: 'summary' } })
    assert.equal(live.data.historical, undefined)
    assert.equal(live.data.root.rootId, 'root-workbench')
    assert.throws(() => workbenchQuery(ctx, store, { kind: 'roots.detail',
      context: { rootId: 'root-workbench', roundId: 'root-workbench:1' } }), error => error.code === 'round-not-found')
    assert.throws(() => workbenchQuery(ctx, store, { kind: 'roots.detail',
      context: { rootId: 'root-workbench', roundId: 'other-root:1760000000000' } }), error => error.code === 'round-not-found')
  })

  if (failed) process.exitCode = 1
  console.log(failed ? `${failed} workbench test(s) failed` : 'all workbench tests passed')
} finally { store.close() }
