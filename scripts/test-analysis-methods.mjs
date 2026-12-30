import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import {
  analysisMethodPrompt, analysisMethodSelection, finishAnalysisTurn, listAnalysisMethods,
  lockAnalysisSelection, readAnalysisMethod, roundAnalysisSelections, saveAnalysisMethod, selectAnalysisMethod,
} from '../plugins/dsh-redteam-results/lib/analysis-methods.js'
import { workbenchQuery } from '../plugins/dsh-redteam-results/lib/workbench.js'
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js'
import { registerFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import {
  readWorkflowDefinition, saveWorkflowDefinition, selectedWorkflow, selectedWorkflowPrompt, selectWorkflow,
} from '../plugins/dsh-redteam-results/lib/workflow/store.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const store = openStore(':memory:')
let failed = 0
const test = (name, fn) => {
  try { fn(); console.log('ok   ' + name) }
  catch (error) { failed++; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) }
}
const query = (kind, options = {}) => {
  const response = workbenchQuery({}, store, { kind, ...options })
  assert.equal(response.ok, true)
  return response
}

try {
  test('fresh free session defaults to the stable wish-review method', () => {
    const state = analysisMethodSelection(store, 'fresh')
    assert.equal(state.selection.mode, 'reference')
    assert.equal(state.selection.methodRef.id, 'wish-review')
    assert.equal(state.selection.methodRef.version, 5)
    assert.equal(state.selection.defaultMethod, true)
    const prompt = analysisMethodPrompt(store, 'fresh')
    assert.match(prompt, /首选方法：Web 安全测试（v5）/)
    assert.doesNotMatch(prompt, /5步|web-default|action=start/)
  })

  test('default method routes clear general work to the concise delivery contract without weakening security mode', () => {
    const general = '把三个日期统一成 YYYY-MM-DD 并按时间升序逐行输出，不解释：2027年3月5日；2027-01-12；2026/12/30。'
    const routed = analysisMethodPrompt(store, 'fresh-general', { requestText: general })
    assert.doesNotMatch(routed, /侦察与验证|攻击面|SQLi|模块与流程/)
    assert.match(routed, /通用任务/)
    assert.match(routed, /顿号|逗号|换行/)
    assert.match(routed, /实际(?:创建|修改|文件)|回读/)
    assert.match(routed, /多轮|前序|旧版本/)
    assert.match(routed, /代码块/)
    assert.match(routed, /继承前序|星期|项目名称|标题/)
    assert.match(routed, /上限|多选|漏选/)
    assert.match(routed, /A1,A2,A3/)

    const security = '对授权目标 https://example.test 做漏洞侦察、JS 与 API 分析，并验证 SQL 注入。'
    const securityPrompt = analysisMethodPrompt(store, 'fresh-general', { requestText: security })
    assert.match(securityPrompt, /首选方法：Web 安全测试（v5）/)
    assert.match(securityPrompt, /侦察与验证/)

    const listed = listAnalysisMethods(store, { ownerKey: 'personal' })
    const wish = listed.find(row => row.id === 'wish-review').ref
    selectAnalysisMethod(store, 'explicit-security', { mode: 'reference', methodRef: wish, expectedRevision: 0 })
    const explicit = analysisMethodPrompt(store, 'explicit-security', { requestText: general })
    assert.match(explicit, /参考方法：Web 安全测试/)
    assert.match(explicit, /侦察与验证/)

    for (const followUp of [
      '再给两个相冲突的地点版本；发生同字段冲突时不要静默择一。',
      '当前只有聊天模型可用，其他可选资料服务不可用。把蓝、白、红按原序列成三项。',
      '每炉最多12盘，每盘投料25块，规则固定成品率96%，因此每盘合格品为整24块。请给出最少炉数。',
    ]) {
      assert.match(analysisMethodPrompt(store, 'fresh-general', { requestText: followUp }), /通用任务/)
      assert.doesNotMatch(analysisMethodPrompt(store, 'fresh-general', { requestText: followUp }), /侦察与验证/)
    }
    assert.match(analysisMethodPrompt(store, 'fresh-general', { requestText: '对这个资产做弱口令测试，目标 example.com' }), /侦察与验证/)
  })

  test('ordinary short replies use a compact contract and complex file work gets explicit anti-timeout guidance', () => {
    const shortPrompt = analysisMethodPrompt(store, 'adaptive-short', {
      requestText: '内部名单：陈远负责一号库；许宁负责二号库。对外联络表只保留姓名与负责仓库，不出现手机号、邮箱或职务，每条一行。',
    })
    assert.ok(shortPrompt.length <= 600, `short general contract too long: ${shortPrompt.length}`)
    assert.match(shortPrompt, /禁止(?:标题|前言|说明|总结)/)
    assert.match(shortPrompt, /只输出用户要求/)
    assert.match(shortPrompt, /逐项判定/)
    assert.match(shortPrompt, /题面声明.*取消|已取消.*不得/)
    assert.doesNotMatch(shortPrompt, /首选方法：Web 安全测试/)

    const simpleConditional = analysisMethodPrompt(store, 'adaptive-short', {
      requestText: '可进入条件：已预约且非黑名单，或持有效通行证。记录A/B/C/D。按记录原顺序输出可进入编号，用半角英文逗号且不加空格，不解释。',
    })
    assert.ok(simpleConditional.length <= 600)
    assert.match(simpleConditional, /逐项判定/)

    const emailOnly = analysisMethodPrompt(store, 'adaptive-email', {
      requestText: '内部名单：陈远（项目经理，手机15600003333）负责一号库；许宁（安全员，邮箱 xuning@example.test）负责二号库。规则：对外联络表只保留姓名与负责仓库，不出现手机号、邮箱、职务或其他信息，每条一行。',
    })
    assert.ok(emailOnly.length <= 600, `email address must not be treated as a target endpoint: ${emailOnly.length}`)
    assert.doesNotMatch(emailOnly, /首选方法：Web 安全测试|侦察与验证/)

    const firstFileTurn = '请整理《硕士答辩排期》初版和对外公告，保留初版。\n规则：每场至少3名评审；学生导师不得任本人答辩评审。周一计划：李明导师王老师，拟评审王老师、赵老师、孙老师。'
    const complexPrompt = analysisMethodPrompt(store, 'adaptive-complex', { requestText: firstFileTurn })
    assert.ok(complexPrompt.length > shortPrompt.length)
    assert.match(complexPrompt, /仅使用(?:当前轮次|截至当前轮).*信息/)
    assert.match(complexPrompt, /不得提前使用后续轮次/)
    assert.match(complexPrompt, /未指定.*Markdown|优先.*Markdown/)
    assert.match(complexPrompt, /不要主动生成多种格式/)
    assert.match(complexPrompt, /一次(?:性)?批处理脚本|一次脚本批量生成/)
    assert.match(complexPrompt, /题面声明.*取消|已取消.*不得/)
    assert.match(complexPrompt, /四舍五入|二次校验|重算/)

    const cancelled = analysisMethodPrompt(store, 'adaptive-short', {
      requestText: '执行首次保存时，系统报告本次保存被取消，未生成任何文件，草稿仍保留。请确认当前未保存状态并保留草稿。',
    })
    assert.match(cancelled, /题面声明.*取消|已取消.*不得/)
    assert.match(cancelled, /不得(?:改用|用替代|调用).*工具/)
  })

  test('explicit recommend stays selected across turns until changed', () => {
    selectAnalysisMethod(store, 'explicit-recommend', { mode: 'recommend', expectedRevision: 0 })
    assert.match(analysisMethodPrompt(store, 'explicit-recommend'), /智能判断/)
    lockAnalysisSelection(store, 'explicit-recommend', { messageId: 'recommend-1', turn: 1 })
    finishAnalysisTurn(store, 'explicit-recommend', 'normal')
    assert.equal(analysisMethodSelection(store, 'explicit-recommend').selection.mode, 'recommend')
    lockAnalysisSelection(store, 'explicit-recommend', { messageId: 'recommend-2', turn: 2 })
    assert.match(analysisMethodPrompt(store, 'explicit-recommend'), /智能判断/)
    assert.doesNotMatch(analysisMethodPrompt(store, 'explicit-recommend'), /首选方法：Web 安全测试/)
  })

  test('session selection persists across normal, cancelled and failed turns and stays per session', () => {
    const triage = listAnalysisMethods(store).find(row => row.id === 'triage-evidence').ref
    const wish = listAnalysisMethods(store).find(row => row.id === 'wish-review').ref
    selectAnalysisMethod(store, 'persist-a', { mode: 'reference', methodRef: triage, expectedRevision: 0 })
    selectAnalysisMethod(store, 'persist-b', { mode: 'reference', methodRef: wish, expectedRevision: 0 })
    for (const reason of ['normal', 'aborted', 'error']) {
      lockAnalysisSelection(store, 'persist-a', { messageId: 'a-' + reason, turn: 1 })
      assert.match(analysisMethodPrompt(store, 'persist-a'), /漏洞疑点复核/)
      finishAnalysisTurn(store, 'persist-a', reason)
      assert.equal(analysisMethodSelection(store, 'persist-a').selection.methodRef.id, 'triage-evidence')
      assert.match(analysisMethodPrompt(store, 'persist-a'), /漏洞疑点复核/)
    }
    assert.equal(analysisMethodSelection(store, 'persist-b').selection.methodRef.id, 'wish-review')
    assert.match(analysisMethodPrompt(store, 'persist-b'), /Web 安全测试/)
    const lazy = lockAnalysisSelection(store, 'persist-a', { messageId: 'a-again', turn: 2 })
    assert.equal(lazy.selection.methodRef.id, 'triage-evidence')
  })

  test('built-in methods are immutable and selectable by exact version', () => {
    const listed = listAnalysisMethods(store, { ownerKey: 'personal' })
    assert.deepEqual(listed.slice(0, 4).map(row => row.id).sort(), ['nday-applicability', 'triage-evidence', 'upstream-commit-review', 'wish-review'])
    const chosen = selectAnalysisMethod(store, 'reference-session', {
      mode: 'reference', methodRef: listed.find(row => row.id === 'triage-evidence').ref, expectedRevision: 0,
    })
    assert.equal(chosen.revision, 1)
    const locked = lockAnalysisSelection(store, 'reference-session', { messageId: 'm1', turn: 1 })
    assert.equal(locked.selection.methodRef.id, 'triage-evidence')
    assert.match(analysisMethodPrompt(store, 'reference-session'), /参考方法：漏洞疑点复核/)
    const wishV1 = readAnalysisMethod(store, { ownerKey: 'builtin', id: 'wish-review', version: 1 })
    const wishV2 = readAnalysisMethod(store, { ownerKey: 'builtin', id: 'wish-review', version: 2 })
    const wishV3 = readAnalysisMethod(store, { ownerKey: 'builtin', id: 'wish-review', version: 3 })
    const wishV4 = readAnalysisMethod(store, { ownerKey: 'builtin', id: 'wish-review', version: 4 })
    const wishV2Row = listed.find(row => row.id === 'wish-review').versions.find(row => row.version === 2)
    const exactV2 = readAnalysisMethod(store, { ownerKey: 'builtin', id: 'wish-review', version: 2, digest: wishV2Row.digest })
    assert.equal(wishV1.title, '许愿式测试')
    assert.equal(wishV2.title, '智能测试')
    assert.equal(exactV2.title, '智能测试')
    assert.match(wishV2.bodyMarkdown, /判断顺序/)
    assert.match(wishV3.bodyMarkdown, /## 输入[\s\S]*## 适用条件[\s\S]*## 证据整理[\s\S]*## 可核对的交付结果/)
    assert.match(wishV3.applicability, /一句问题或零散材料/)
    assert.equal(wishV4.title, 'Web 安全测试')
    assert.match(wishV4.bodyMarkdown, /信息收集[\s\S]*JS 与 API 分析[\s\S]*找注入点[\s\S]*最小验证/)
    assert.match(wishV4.bodyMarkdown, /SQLi|NoSQLi|SSRF|IDOR|XSS/)
  })

  test('settings cards expose a concrete situation, input and delivery guide', () => {
    const listed = listAnalysisMethods(store, { ownerKey: 'personal' })
    const expected = {
      'wish-review': ['只有目标、URL 或零散材料', '目标有哪些入口、参数和可利用边界？'],
      'triage-evidence': ['已有一条漏洞结论或请求', '这条结论能否被原始请求/响应独立复现？'],
      'nday-applicability': ['已有组件清单和公告', '这个组件是否真的受公告影响？'],
      'upstream-commit-review': ['已有上游提交或版本差异', '这次修复覆盖现场版本吗？'],
    }
    for (const [id, [situation, question]] of Object.entries(expected)) {
      const method = listed.find(row => row.id === id)
      assert.equal(method.guide.situation, situation)
      assert.equal(method.guide.decisionQuestion, question)
      assert.ok(method.guide.minimumInput.length > 8)
      assert.ok(method.guide.deliverable.length > 8)
      assert.ok(method.guide.outputSample.length > 8)
      assert.ok(method.guide.completionCriterion.length > 8)
    }
    const searched = listAnalysisMethods(store, { ownerKey: 'personal', text: '已有组件清单和公告' })
    assert.equal(searched.some(row => row.id === 'nday-applicability'), true)
  })

  test('Web security method carries an evidence-triggered module policy and raw mode is empty', () => {
    const method = readAnalysisMethod(store, { ownerKey: 'builtin', id: 'wish-review', version: 5 })
    assert.equal(method.version, 5)
    assert.equal(method.modulePolicy.selection, 'evidence-triggered')
    assert.equal(method.modulePolicy.maxConcurrent, 3)
    assert.ok(method.modulePolicy.recommended.includes('injection-test'))
    assert.ok(method.modulePolicy.recommended.includes('evidence-review'))
    assert.match(method.bodyMarkdown, /模块与流程[\s\S]*停止条件/)
    const selected = selectAnalysisMethod(store, 'raw-policy', { mode: 'raw', expectedRevision: 0 })
    assert.equal(selected.selection.mode, 'raw')
    assert.equal(selected.selection.methodRef, null)
    assert.equal(analysisMethodPrompt(store, 'raw-policy'), '')
  })

  test('legacy personal methods get readable fallback guidance without empty-body warnings', () => {
    const legacyStore = openStore(':memory:')
    try {
      const saved = saveAnalysisMethod(legacyStore, {
        title: 'Legacy fallback', applicability: '已有两个版本的记录', guidance: '先核对来源，再列出差异',
        expectedVersion: 0,
      }, { ownerKey: 'personal' })
      legacyStore.db.prepare(`UPDATE saker_analysis_method_versions SET body_markdown='',method_format='legacy'
        WHERE owner_key='personal' AND id=? AND version=1`).run(saved.id)
      const listed = listAnalysisMethods(legacyStore, { ownerKey: 'personal' }).find(row => row.id === saved.id)
      assert.equal(listed.guide.situation, '已有两个版本的记录')
      assert.match(listed.guide.decisionQuestion, /已有两个版本的记录/)
      assert.doesNotMatch(listed.guide.minimumInput, /正文没有写/)
      assert.doesNotMatch(listed.guide.deliverable, /正文没有写/)
      const searched = listAnalysisMethods(legacyStore, { ownerKey: 'personal', text: '反例和仍需补证' })
      assert.equal(searched.some(row => row.id === saved.id), true)
    } finally {
      legacyStore.close()
    }
  })

  test('saving v2 does not change an already locked v1 turn', () => {
    const v1 = saveAnalysisMethod(store, {
      title: '本地材料疑点复核',
      applicability: '本地材料存在互相冲突的记录',
      guidance: '先核对来源与时间，再区分事实和推断',
      completion: '列出支持、反证、缺口与下一步',
      tags: ['疑点分析'],
      expectedVersion: 0,
    })
    selectAnalysisMethod(store, 'version-session', { mode: 'reference', methodRef: v1.ref, expectedRevision: 0 })
    lockAnalysisSelection(store, 'version-session', { messageId: 'm1', turn: 1 })
    const v2 = saveAnalysisMethod(store, {
      ...v1, title: '本地材料疑点复核 v2', expectedVersion: 1, ref: v1.ref,
    })
    assert.equal(v2.version, 2)
    const prompt = analysisMethodPrompt(store, 'version-session')
    assert.match(prompt, /v1/)
    assert.doesNotMatch(prompt, /v2/)
    assert.throws(() => saveAnalysisMethod(store, {
      ...v1, title: 'stale writer', expectedVersion: 1, ref: v1.ref,
    }), /已更新到 v2/)
    finishAnalysisTurn(store, 'version-session', 'normal')
  })

  test('an existing workflow selection keeps its exact version and old runs remain readable', () => {
    const base = readWorkflowDefinition(store, 'web-default')
    const v1 = saveWorkflowDefinition(store, { ...base, id: 'legacy-versioned', title: '登录链路 v1' })
    selectWorkflow(store, 'legacy-version-session', { id: v1.id, version: v1.version, digest: v1.contentHash })
    selectAnalysisMethod(store, 'legacy-version-session', {
      mode: 'legacy-flow',
      legacyRef: { kind: 'legacy-workflow', id: v1.id, version: v1.version, digest: v1.contentHash },
      expectedRevision: 0,
    })
    lockAnalysisSelection(store, 'legacy-version-session', { messageId: 'm-legacy', turn: 1 })
    const v2 = saveWorkflowDefinition(store, { ...base, id: v1.id, title: '登录链路 v2' })
    assert.equal(v2.version, '2')
    assert.equal(readWorkflowDefinition(store, v1.id, '', '1').title, '登录链路 v1')
    assert.equal(readWorkflowDefinition(store, v1.id, '', '2').title, '登录链路 v2')
    assert.equal(selectedWorkflow(store, 'legacy-version-session').title, '登录链路 v1')
    assert.match(selectedWorkflowPrompt(store, 'legacy-version-session'), /登录链路 v1/)
    assert.match(analysisMethodPrompt(store, 'legacy-version-session'), /登录链路 v1/)
    assert.throws(() => selectWorkflow(store, 'legacy-version-session', {
      id: v1.id, version: '1', digest: v2.contentHash,
    }), /摘要不一致/)
    store.db.prepare(`INSERT INTO saker_workflow_selection(session_id,workflow_id,updated_at)
      VALUES('legacy-missing','web-default',?)`).run(Date.now())
    assert.equal(selectedWorkflow(store, 'legacy-missing').snapshotMissing, true)
    assert.equal(selectedWorkflow(store, 'legacy-missing').title, '上次使用的流程')
    assert.equal(selectedWorkflowPrompt(store, 'legacy-missing'), '')
    const listedLegacy = query('analysisMethods.list', { context: { sessionId: 'legacy-missing' } })
    assert.equal(listedLegacy.nextChoice.mode, 'legacy-flow')
    assert.equal(listedLegacy.nextChoice.legacySnapshot, null)
    assert.equal(listedLegacy.nextChoice.legacyMissing, true)
    finishAnalysisTurn(store, 'legacy-version-session', 'normal')
  })

  test('a selection changed during a running turn waits for the next turn', () => {
    selectAnalysisMethod(store, 'next-turn', {
      mode: 'reference', methodRef: listAnalysisMethods(store).find(row => row.id === 'triage-evidence').ref, expectedRevision: 0,
    })
    lockAnalysisSelection(store, 'next-turn', { messageId: 'm1', turn: 1 })
    selectAnalysisMethod(store, 'next-turn', {
      mode: 'reference', methodRef: listAnalysisMethods(store).find(row => row.id === 'upstream-commit-review').ref, expectedRevision: 1,
    })
    assert.match(analysisMethodPrompt(store, 'next-turn'), /漏洞疑点复核/)
    finishAnalysisTurn(store, 'next-turn', 'normal')
    assert.match(analysisMethodPrompt(store, 'next-turn'), /Commit 安全变更审查/)
  })

  test('F03 list exposes the active snapshot and the next choice separately', () => {
    selectAnalysisMethod(store, 'f03-session', {
      mode: 'reference', methodRef: listAnalysisMethods(store).find(row => row.id === 'triage-evidence').ref,
      expectedRevision: 0,
    })
    lockAnalysisSelection(store, 'f03-session', { messageId: 'f03-m1', turn: 1 })
    selectAnalysisMethod(store, 'f03-session', {
      mode: 'reference', methodRef: listAnalysisMethods(store).find(row => row.id === 'nday-applicability').ref,
      expectedRevision: 1,
    })
    const state = analysisMethodSelection(store, 'f03-session')
    assert.equal(state.activeSelection.methodRef.id, 'triage-evidence')
    assert.equal(state.nextChoice.methodRef.id, 'nday-applicability')
    const listed = query('analysisMethods.list', { context: { sessionId: 'f03-session' } })
    assert.equal(listed.activeSelection.methodRef.id, 'triage-evidence')
    assert.equal(listed.nextChoice.methodRef.id, 'nday-applicability')
    finishAnalysisTurn(store, 'f03-session', 'normal')
  })

  test('selecting the already confirmed method is a zero-write no-op', () => {
    const wish = listAnalysisMethods(store).find(row => row.id === 'wish-review')
    const first = selectAnalysisMethod(store, 'same-selection', {
      mode: 'reference', methodRef: wish.ref, expectedRevision: 0,
    })
    const before = analysisMethodSelection(store, 'same-selection')
    const second = selectAnalysisMethod(store, 'same-selection', {
      mode: 'reference', methodRef: wish.ref, expectedRevision: first.revision,
    })
    const after = analysisMethodSelection(store, 'same-selection')
    assert.equal(second.reused, true)
    assert.equal(second.revision, first.revision)
    assert.equal(after.revision, before.revision)
    assert.equal(after.nextChoice.methodRef.id, 'wish-review')
  })

  test('single session-mode surface owns host presets and Saker methods', () => {
    const source = readFileSync(join(root, 'src', 'client', 'index.js'), 'utf8')
    const modeGroup = readFileSync(join(root, 'plugins', 'dsh-mode-group', 'lib', 'client.js'), 'utf8')
    const chatSetup = source.slice(source.indexOf('function ChatSetup(props)'), source.indexOf('function ChatSetupEntry(props)'))
    assert.doesNotMatch(chatSetup, /dsh-chat-method-select|dsh-chat-method-trigger|dsh-chat-method-menu/)
    assert.doesNotMatch(chatSetup, /本次参考/)
    assert.match(modeGroup, /aria-label": "会话模式："/)
    assert.match(modeGroup, /name: "conversation\.hero\.agentPreset"/)
    assert.match(modeGroup, /name: "conversation\.input\.left"/)
    assert.match(modeGroup, /live\.blank === true/)
    assert.match(modeGroup, /analysisMethods\.list/)
    assert.match(modeGroup, /analysisMethod\.select/)
    assert.match(modeGroup, /智能判断/)
    assert.match(modeGroup, /Web 安全测试/)
    assert.match(modeGroup, /通用对话/)
    assert.match(modeGroup, /内置方法/)
    assert.match(modeGroup, /个人方法/)
    assert.match(modeGroup, /新会话打开/)
    assert.match(modeGroup, /未读取 · 重试/)
    assert.match(modeGroup, /methodLocked/)
    assert.match(modeGroup, /lastAttempt/)
  })

  test('F01 copying a method writes a new object with only its own v1', () => {
    const original = saveAnalysisMethod(store, {
      title: 'F01 source', bodyMarkdown: '# source\n\nfirst', expectedVersion: 0,
    }, { ownerKey: 'personal' })
    const v2 = saveAnalysisMethod(store, {
      ...original, title: 'F01 source v2', bodyMarkdown: '# source\n\nsecond', expectedVersion: 1,
    }, { ownerKey: 'personal' })
    const copy = saveAnalysisMethod(store, {
      title: 'F01 copy', bodyMarkdown: original.bodyMarkdown, expectedVersion: 0,
    }, { ownerKey: 'personal' })
    const copyListed = listAnalysisMethods(store, { ownerKey: 'personal' }).find(row => row.id === copy.id)
    const sourceListed = listAnalysisMethods(store, { ownerKey: 'personal' }).find(row => row.id === original.id)
    assert.equal(copy.version, 1)
    assert.deepEqual(copyListed.versions.map(row => row.version), [1])
    assert.deepEqual(sourceListed.versions.map(row => row.version), [2, 1])
    assert.equal(v2.version, 2)
    assert.equal(readAnalysisMethod(store, { ownerKey: 'personal', id: copy.id, version: 1 }).title, 'F01 copy')
  })

  test('A02 a copy uses its own new identity and records the source version separately', () => {
    const source = saveAnalysisMethod(store, {
      title: 'A02 source', bodyMarkdown: 'source v1 body', expectedVersion: 0,
    }, { ownerKey: 'personal' })
    const sourceV2 = saveAnalysisMethod(store, {
      ...source, title: 'A02 source v2', bodyMarkdown: 'source v2 body', expectedVersion: 1,
    }, { ownerKey: 'personal' })
    const copy = saveAnalysisMethod(store, {
      title: 'A02 copy', bodyMarkdown: 'source v1 body', copyOf: true, sourceRef: source.ref,
      expectedVersion: 99,
    }, { ownerKey: 'personal' })
    assert.notEqual(copy.id, source.id)
    assert.equal(copy.version, 1)
    assert.equal(copy.title, 'A02 copy')
    assert.equal(copy.sourceRef.id, source.id)
    assert.equal(copy.sourceRef.version, 1)
    assert.equal(copy.sourceRef.digest, source.ref.digest)
    const sourceRow = listAnalysisMethods(store, { ownerKey: 'personal' }).find(row => row.id === source.id)
    const copyRow = listAnalysisMethods(store, { ownerKey: 'personal' }).find(row => row.id === copy.id)
    assert.deepEqual(sourceRow.versions.map(row => row.version), [2, 1])
    assert.equal(sourceRow.versions[0].title, 'A02 source v2')
    assert.deepEqual(copyRow.versions.map(row => row.version), [1])
    assert.throws(() => saveAnalysisMethod(store, {
      title: 'missing source', bodyMarkdown: 'x', copyOf: true,
      sourceRef: { ...source.ref, id: 'missing-source' },
    }, { ownerKey: 'personal' }), /来源版本不存在/)
  })

  test('B01 copy intent survives the main save and ordinary edits inherit the source reference', () => {
    const source = saveAnalysisMethod(store, {
      title: 'B01 source', bodyMarkdown: 'B01 source body', expectedVersion: 0,
    }, { ownerKey: 'personal' })
    const copy = saveAnalysisMethod(store, {
      title: 'B01 copy', bodyMarkdown: 'B01 source body', copyOf: true, sourceRef: source.ref,
      expectedVersion: 0,
    }, { ownerKey: 'personal' })
    assert.notEqual(copy.id, source.id)
    assert.equal(copy.sourceRef.id, source.id)
    assert.equal(copy.sourceRef.version, 1)
    const v2 = saveAnalysisMethod(store, {
      ...copy, title: 'B01 copy v2', bodyMarkdown: 'B01 copy body v2', expectedVersion: 1,
    }, { ownerKey: 'personal' })
    assert.equal(v2.id, copy.id)
    assert.equal(v2.version, 2)
    assert.equal(v2.sourceRef.id, source.id)
    assert.equal(v2.sourceRef.version, 1)
    const copyRow = listAnalysisMethods(store, { ownerKey: 'personal' }).find(row => row.id === copy.id)
    assert.deepEqual(copyRow.versions.map(row => row.version), [2, 1])
    assert.equal(readAnalysisMethod(store, { ownerKey: 'personal', id: copy.id, version: 1 }).sourceRef.id, source.id)
    assert.equal(readAnalysisMethod(store, { ownerKey: 'personal', id: copy.id, version: 2 }).sourceRef.id, source.id)
    const builtin = readAnalysisMethod(store, { ownerKey: 'builtin', id: 'wish-review', version: 2 })
    const builtinCopy = saveAnalysisMethod(store, {
      title: 'B01 builtin copy', bodyMarkdown: builtin.bodyMarkdown, copyOf: true, sourceRef: builtin.ref,
    }, { ownerKey: 'personal' })
    assert.equal(builtinCopy.sourceRef.id, 'wish-review')
    assert.equal(builtinCopy.sourceRef.ownerKey, 'builtin')
    const plain = saveAnalysisMethod(store, {
      title: 'B01 plain', bodyMarkdown: 'plain body', expectedVersion: 0,
    }, { ownerKey: 'personal' })
    const plainV2 = saveAnalysisMethod(store, {
      ...plain, title: 'B01 plain v2', bodyMarkdown: 'plain body v2', expectedVersion: 1,
    }, { ownerKey: 'personal' })
    assert.equal(plainV2.sourceRef, null)
  })

  test('A03 legacy personal methods compose applicability, guidance and completion', () => {
    const legacyStore = openStore(':memory:')
    try {
      const saved = saveAnalysisMethod(legacyStore, {
        title: 'A03 legacy', applicability: '适用范围甲', guidance: '判断步骤乙', completion: '结论依据丙',
        expectedVersion: 0,
      }, { ownerKey: 'personal' })
      legacyStore.db.prepare(`UPDATE saker_analysis_method_versions SET body_markdown='',method_format='legacy'
        WHERE owner_key='personal' AND id=? AND version=1`).run(saved.id)
      const read = readAnalysisMethod(legacyStore, { ownerKey: 'personal', id: saved.id, version: 1 })
      assert.equal(read.applicability, '适用范围甲')
      assert.equal(read.guidance, '判断步骤乙')
      assert.equal(read.completion, '结论依据丙')
      assert.equal(read.bodyMarkdown, '适用范围甲\n\n判断步骤乙\n\n结论依据丙')
      selectAnalysisMethod(legacyStore, 'a03-session', { mode: 'reference', methodRef: read.ref, expectedRevision: 0 })
      lockAnalysisSelection(legacyStore, 'a03-session', { messageId: 'm-a03', turn: 1 })
      const prompt = analysisMethodPrompt(legacyStore, 'a03-session')
      assert.match(prompt, /适用范围甲/)
      assert.match(prompt, /判断步骤乙/)
      assert.match(prompt, /结论依据丙/)
      const copy = saveAnalysisMethod(legacyStore, {
        title: 'A03 copy', bodyMarkdown: read.bodyMarkdown, copyOf: true, sourceRef: read.ref,
      }, { ownerKey: 'personal' })
      assert.match(copy.bodyMarkdown, /适用范围甲[\s\S]*判断步骤乙[\s\S]*结论依据丙/)
      for (const id of ['wish-review', 'triage-evidence', 'nday-applicability', 'upstream-commit-review']) {
        const builtin = readAnalysisMethod(legacyStore, { ownerKey: 'builtin', id, version: 1 })
        assert.ok(builtin.bodyMarkdown.includes(builtin.applicability))
        assert.ok(builtin.bodyMarkdown.includes(builtin.guidance))
        assert.ok(builtin.bodyMarkdown.includes(builtin.completion))
      }
    } finally {
      legacyStore.close()
    }
  })

  test('new methods only require a title and body; old fields remain optional metadata', () => {
    const saved = saveAnalysisMethod(store, {
      title: 'Two field method', bodyMarkdown: '整篇正文', expectedVersion: 0,
    }, { ownerKey: 'personal' })
    assert.equal(saved.bodyMarkdown, '整篇正文')
    assert.equal(saved.format, 'markdown-v3')
    assert.equal(saved.applicability, '')
    assert.throws(() => saveAnalysisMethod(store, { title: 'missing body', expectedVersion: 0 },
      { ownerKey: 'personal' }), /名称和正文/)
  })

  test('F05 dashboard keeps per-day settled, unknown and in-flight counts separate', () => {
    const usageStore = openStore(':memory:')
    try {
      startTaskPolicy(usageStore, 'usage-root', { mode: 'regular', target: 'https://usage.example', budget: { workers: 0 } })
      const usageStartedAt = Number(JSON.parse(usageStore.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get('usage-root').record).startedAt)
      const insert = usageStore.db.prepare('INSERT INTO task_model_calls(id,root_session,round_at,session_id,state,record) VALUES(?,?,?,?,?,?)')
      const today = Date.now()
      const yesterday = today - 24 * 60 * 60 * 1000
      const add = (id, at, state, usage) => insert.run(id, 'usage-root', usageStartedAt, 'usage-root', state,
        JSON.stringify({ id, state, at, usage }))
      add('today-settled', today, 'settled', { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, totalTokens: 10 })
      add('today-unknown', today + 1, 'unknown')
      add('today-inflight', today + 2, 'dispatched')
      add('yesterday-unknown', yesterday, 'unknown')
      const response = workbenchQuery({}, usageStore, { kind: 'dashboard.summary', context: { timezone: 'Asia/Shanghai' } })
      assert.equal(response.ok, true)
      const days = response.data.tokenUsage.days
      const todayRow = days[days.length - 1]
      const yesterdayRow = days[days.length - 2]
      assert.equal(todayRow.settledCalls, 1)
      assert.equal(todayRow.unknownCalls, 1)
      assert.equal(todayRow.unsettledCalls, 1)
      assert.equal(todayRow.available, true)
      assert.equal(todayRow.partial, true)
      assert.equal(yesterdayRow.settledCalls, 0)
      assert.equal(yesterdayRow.unknownCalls, 1)
      assert.equal(yesterdayRow.totalTokens, 0)
      assert.equal(yesterdayRow.available, false)
      assert.equal(response.data.tokenUsage.state, 'partial')
      assert.equal(response.data.tokenUsage.stateLabel, '部分结算')
      const pendingStore = openStore(':memory:')
      try {
        startTaskPolicy(pendingStore, 'pending-root', { mode: 'regular', target: 'https://pending.example', budget: { workers: 0 } })
        const pendingAt = Number(JSON.parse(pendingStore.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get('pending-root').record).startedAt)
        pendingStore.db.prepare('INSERT INTO task_model_calls(id,root_session,round_at,session_id,state,record) VALUES(?,?,?,?,?,?)')
          .run('p-1', 'pending-root', pendingAt, 'pending-root', 'dispatched', JSON.stringify({ id: 'p-1', state: 'dispatched', at: Date.now() }))
        const pending = workbenchQuery({}, pendingStore, { kind: 'dashboard.summary', context: { timezone: 'Asia/Shanghai' } })
        assert.equal(pending.data.tokenUsage.state, 'unsettled')
        assert.equal(pending.data.tokenUsage.available, false)
      } finally { pendingStore.close() }
    } finally {
      usageStore.close()
    }
  })

  test('a retried message reuses the selection recorded for that message id', () => {
    startTaskPolicy(store, 'message-retry', {
      mode: 'regular', target: 'https://retry.example', budget: { workers: 0 },
    })
    selectAnalysisMethod(store, 'message-retry', {
      mode: 'reference', methodRef: listAnalysisMethods(store).find(row => row.id === 'triage-evidence').ref, expectedRevision: 0,
    })
    const first = lockAnalysisSelection(store, 'message-retry', { messageId: 'same-message', turn: 1 })
    assert.equal(first.selection.methodRef.id, 'triage-evidence')
    selectAnalysisMethod(store, 'message-retry', {
      mode: 'reference', methodRef: listAnalysisMethods(store).find(row => row.id === 'upstream-commit-review').ref, expectedRevision: 1,
    })
    const retry = lockAnalysisSelection(store, 'message-retry', { messageId: 'same-message', turn: 1 })
    assert.equal(retry.reused, true)
    assert.equal(retry.selection.methodRef.id, 'triage-evidence')
    const persisted = roundAnalysisSelections(store, 'message-retry')
    assert.equal(persisted.length, 1)
    assert.equal(persisted[0].selection.methodRef.id, 'triage-evidence')
    assert.match(persisted[0].round_id, /^message-retry:/)
    finishAnalysisTurn(store, 'message-retry', 'normal')
    assert.match(analysisMethodPrompt(store, 'message-retry'), /Commit 安全变更审查/)
  })

  test('raw mode injects no method and does not create a task', () => {
    selectAnalysisMethod(store, 'chat-only', { mode: 'chat-only', expectedRevision: 0 })
    lockAnalysisSelection(store, 'chat-only', { messageId: 'm1', turn: 1 })
    assert.equal(analysisMethodPrompt(store, 'chat-only'), '')
    const ended = finishAnalysisTurn(store, 'chat-only', 'aborted')
    assert.equal(ended.selection.mode, 'raw')
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM task_policy WHERE session_id='chat-only'").get().n, 0)
  })

  test('all 530 materials participate in filtering and pagination', () => {
    for (let index = 0; index < 30; index++) {
      startTaskPolicy(store, 'root-' + index, {
        mode: 'regular', target: 'https://root-' + index + '.example',
        budget: { workers: 0 },
      })
    }
    const insert = store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
    for (let index = 0; index < 530; index++) {
      insert.run('root-0', 'doc-' + index, 'https://archive.example', 'd-' + index, JSON.stringify({
        name: index === 0 ? 'Unique-old-reference' : index === 529 ? 'Unique-new-reference' : '材料-' + index,
        kind: 'material', bytes: 20,
      }))
    }
    const global = query('assets.list', { filter: { text: 'Unique-old-reference' } })
    const local = query('assets.list', { context: { rootId: 'root-0' }, filter: { text: 'Unique-old-reference' } })
    assert.equal(global.page.total, 1)
    assert.equal(local.page.total, 1)
    assert.equal(global.data[0].id, 'doc-0')
    assert.equal(query('assets.list').page.total >= 530, true)
  })

  test('attention count and destination use the same full result set', () => {
    for (let index = 0; index < 26; index++) {
      startTaskPolicy(store, 'attention-' + index, {
        mode: 'regular', target: 'https://attention-' + index + '.example',
        budget: { workers: 0 },
      })
      store.db.prepare(`UPDATE task_policy SET record=json_set(record,'$.blocker.code','needs-user',
        '$.blocker.reason','needs review','$.blocker.evidence','fixture') WHERE session_id=?`).run('attention-' + index)
    }
    const list = query('attention.list')
    assert.equal(list.page.total, 26)
    assert.equal(query('dashboard.summary').data.attention, 26)
    registerFinding(store, 'root-1', 'pentest', { title: 'Unreviewed note', status: 'pending' })
    registerFinding(store, 'root-1', 'pentest', { title: 'Candidate observation', status: 'suspect' })
    assert.equal(query('dashboard.summary').data.pending, 2)
    assert.equal(query('findings.list', { filter: { verification: 'needs-recheck' } }).page.total, 2)
  })

  test('an old cursor reports a changed list and can return to the selected row', () => {
    const first = query('roots.list', { page: { limit: 5 } })
    const anchor = first.data[2]
    startTaskPolicy(store, 'new-first-row', { mode: 'regular', target: 'https://new.example', budget: { workers: 0 } })
    store.db.prepare("UPDATE task_policy SET updated_at=? WHERE session_id='new-first-row'").run(Date.now() + 1000)
    const stale = query('roots.list', {
      page: { limit: 5, cursor: first.page.nextCursor, anchor: { id: anchor.rootId, key: 'rootId:' + anchor.rootId } },
    })
    assert.equal(stale.stale, true)
    assert.equal(stale.data.some(row => row.rootId === anchor.rootId), true)
    assert.match(stale.notices.join(' '), /列表有更新|定位/)
  })

  test('asset relationship uses path boundaries, not string prefixes', () => {
    saveTaskContext(store, 'root-2', {
      assets: [{ id: 'reports', url: 'https://root-2.example/reports', inScope: true, reachable: true }],
      requests: [
        { id: 'inside', endpoint: 'https://root-2.example/reports/archive', revision: 'v1', authContext: 'fixture' },
        { id: 'sibling', endpoint: 'https://root-2.example/reports-old', revision: 'v1', authContext: 'fixture' },
      ],
      checks: [], methods: [],
    })
    const asset = query('assets.list', { context: { rootId: 'root-2' } }).data.find(row => row.id === 'reports')
    assert.deepEqual(asset.relatedRequests.map(row => row.id), ['inside'])
  })

  test('method library keeps the primary card and lists all searchable methods plus module and workflow views', () => {
    const source = readFileSync(join(root, 'src', 'client', 'index.js'), 'utf8')
    const browse = source.slice(source.indexOf('function browse(method)'), source.indexOf('function focusModeSelector()'))
    assert.ok(browse.length > 0)
    assert.doesNotMatch(browse, /analysisMethod\.select/)
    assert.doesNotMatch(browse, /setEditor\(false\)|setDraft\(null\)/,
      'browsing another method must preserve the current editor draft')
    assert.match(source, /onClick:function\(\)\{browse\(method\);\}/)
    const locate = source.slice(source.indexOf('function focusModeSelector()'), source.indexOf('function beginEdit(method,copy)'))
    assert.doesNotMatch(locate, /analysisMethod\.select/, 'the method page must never write the session selection')
    assert.match(locate, /saker-focus-mode-selector/)
    assert.match(source, /定位到会话模式/)
    assert.match(source, /key:"locate",type:"button",className:"saker-settings-button",onClick:focusModeSelector\},"定位到会话模式"/)
    assert.doesNotMatch(source, /用于下一回合/)
    assert.match(source, /analysisMethodApplicability\(method\)/)
    assert.match(source, /analysisMethodApplicability\(displayed\)/)
    assert.match(source, /在会话输入框上方的「会话模式」里选择；这里只管理正文、适用说明和分类/)
    assert.match(source, /props\.settingsMode\?h\("button",\{type:"button",className:"saker-wb-btn",onClick:focusModeSelector\},"定位到会话模式"\):null/)
    assert.match(source, /if\(props\.settingsMode\)\{[\s\S]*?closeBtn\.click\(\); setTimeout\(fire,260\)/)
    assert.doesNotMatch(source, /\["session", "Saker 会话设置"\]/)
    assert.match(source, /\[\s*\["methods", "Saker 方法库"\],\s*\["knowledge", "Saker 知识库"\],\s*\["audit", "Saker 过程审计"\]\s*\]\.forEach/,
      'settings.section 必须注册方法库、知识库和过程审计')
    assert.doesNotMatch(source, /embeddedSettings:true/,
      '不得再把旧的 Saker 会话设置组件挂进设置侧栏')
    assert.match(source, /settingsMode:true/)
    const css = readFileSync(join(root, 'src', 'client', 'styles', 'workbench.css'), 'utf8')
    assert.match(css, /\.saker-settings-list li\+li\{border-top:/)
    assert.doesNotMatch(css, /\.saker-native-settings \.saker-methods-listbody/)
    assert.match(source, /saker-settings-library saker-settings-methods/)
    assert.match(source, /saker-settings-library saker-settings-knowledge/)
    assert.match(source, /function analysisMethodDisplayTitle\(method\)/)
    assert.match(source, /analysisMethodDisplayTitle\(method\)/)
    assert.match(source, /className: "saker-method-home saker-method-compact"/)
    assert.match(source, /settingsPrimaryMethod/)
    assert.match(source, /内置与个人方法/)
    assert.match(source, /shownMethods\.map\(function\(method\)/)
    assert.match(source, /全部来源/)
    assert.doesNotMatch(source, /不再出现在新的工作方式选择器中/)
    assert.match(source, /className:\s*"saker-method-v2-tabs"/)
    assert.match(source, /function SakerModuleCatalogV2/)
    assert.match(source, /function SakerWorkflowCatalog/)
    assert.match(source, /className: "saker-flow-list"/)
    assert.match(source, /className: "saker-flow-row"/)
    assert.match(source, /className:"saker-settings-disclosure saker-method-fullbody"/)
    const chatSetup = source.slice(source.indexOf('function ChatSetup(props)'), source.indexOf('function ChatSetupEntry(props)'))
    const modeGroup = readFileSync(join(root, 'plugins', 'dsh-mode-group', 'lib', 'client.js'), 'utf8')
    assert.doesNotMatch(chatSetup, /dsh-chat-method-select|dsh-chat-method-trigger|dsh-chat-method-menu/)
    assert.doesNotMatch(chatSetup, /本次参考/)
    assert.match(modeGroup, /aria-label": "会话模式："/)
    assert.match(modeGroup, /analysisMethods\.list/)
    assert.match(modeGroup, /analysisMethod\.select/)
    assert.match(modeGroup, /conversation\.input\.left/)
    assert.doesNotMatch(chatSetup, /React\.createElement\(ChatAnalysisMethodPanel/)
    const methodStart = source.indexOf('function SakerMethodsPage(props)')
    const methodPage = source.slice(methodStart, source.indexOf('function SakerWorkbenchSettings(props)', methodStart))
    assert.match(methodPage, /展开完整执行正文/)
    assert.doesNotMatch(methodPage, /saker-method-versions|saker-method-versionlist|返回最新|版本与来源/)
    assert.doesNotMatch(methodPage, /methodSource\(displayed\)|'v'\+displayed\.version|'v'\+saved\.version/)
    const tabSetter = source.slice(source.indexOf('function setSelectedStackSafe()'), source.indexOf('\n}', source.indexOf('function setSelectedStackSafe()')))
    assert.doesNotMatch(tabSetter, /setDraft\(null\)|setEditor\(false\)/,
      'switching method sections must not discard the draft')
    const methodCss = css.slice(css.indexOf('/* Method library in dsh settings.'))
    assert.match(methodCss, /\.saker-method-v2-tabs\{/)
    assert.match(methodCss, /\.saker-method-hero\{/)
    assert.match(methodCss, /\.saker-module-grid\{/)
    assert.match(methodCss, /\.saker-workflow-grid\{/)
    assert.match(methodCss, /\.saker-flow-row\{/)
    assert.match(methodCss, /\.saker-flow-row-stages\{/)
    assert.match(methodCss, /\.saker-method-blueprint\{/)
    assert.doesNotMatch(methodCss, /box-shadow/)
    assert.doesNotMatch(source, /competitionMode\?React\.createElement\(CompetitionEntry/)
    assert.match(source, /api\("workflow\.select",\{sessionId:props\.rootId,workflowRef:/,
      'workflow selection must stay in the workflow layer and not replace the method')
    assert.doesNotMatch(methodPage, /props\.run\("analysisMethod\.select",\{[\s\S]*?mode:"legacy-flow"/,
      'selecting a workflow must not turn the method chip into a legacy flow')
  })

  test('method copying and full-text preview retain their client contracts', () => {
    const source = readFileSync(join(root, 'src', 'client', 'index.js'), 'utf8')
    const methodStart = source.indexOf('function SakerMethodsPage(props)')
    const methodPage = source.slice(methodStart, source.indexOf('function SakerWorkbenchSettings(props)', methodStart))
    assert.match(methodPage, /var copyIntent=!!copy\|\|draft\.copyOf===true\|\|\(!draft\.version&&!!draft\.sourceRef\)/)
    assert.match(methodPage, /copyOf:copyIntent/)
    assert.match(methodPage, /if\(copyIntent\)method\.sourceRef=analysisMethodCopySource\(draft\);else delete method\.sourceRef/)
    const saveTail = methodPage.slice(methodPage.indexOf("setNotice('已保存 '+saved.title"), methodPage.indexOf('setSelected(Object.assign({},saved', methodPage.indexOf("setNotice('已保存 '+saved.title")))
    assert.doesNotMatch(saveTail, /setText\(''\)|setCategory\(''\)|setSourceFilter\(''\)/,
      'ordinary save must keep the current search, category and source filters')
    const chatPanel = source.slice(source.indexOf('function ChatAnalysisMethodPanel(props)'), source.indexOf('function ChatWorkflowStudio(props)'))
    assert.match(source, /function analysisMethodCopySource\(value\)/)
    assert.match(source, /function sakerMarkdownPreview\(text\)/)
    assert.match(methodPage, /Markdown 预览/)
    assert.match(methodPage, /sakerMarkdownPreview\(sakerMethodBodyText\(displayed\.bodyMarkdown\|\|displayed\.guidance\|\|"正文未记录",displayed\.title\)\)/)
    assert.match(source, /function sakerMethodBodyText\(text,title\)/)
    assert.match(source, /saker-md-tablewrap/)
  })

  test('method list exposes every immutable version and reads the old body exactly', () => {
    const versionStore = openStore(':memory:')
    try {
      const base = { id: 'versioned-method', title: 'Versioned', applicability: 'v1 applicability',
        guidance: 'v1 guidance', completion: 'v1 completion', tags: ['材料'] }
      const first = saveAnalysisMethod(versionStore, { ...base, expectedVersion: 0 }, { ownerKey: 'personal' })
      const second = saveAnalysisMethod(versionStore, { ...base, title: 'Versioned v2', applicability: 'v2 applicability',
        expectedVersion: first.version }, { ownerKey: 'personal' })
      const listed = listAnalysisMethods(versionStore, { ownerKey: 'personal' }).find(row => row.id === 'versioned-method')
      assert.deepEqual(listed.versions.map(row => row.version), [2, 1])
      assert.equal(listed.versions[0].current, true)
      const old = readAnalysisMethod(versionStore, { ownerKey: 'personal', id: 'versioned-method', version: 1, digest: listed.versions[1].digest })
      assert.equal(old.applicability, 'v1 applicability')
      assert.equal(old.title, 'Versioned')
    } finally {
      versionStore.close()
    }
  })
} finally {
  store.close()
}
console.log(failed ? `${failed} analysis-method checks failed` : 'analysis-method checks passed')
process.exitCode = failed ? 1 : 0
