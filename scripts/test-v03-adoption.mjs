import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import {
  saveAnalysisMethod,
  selectAnalysisMethod,
  lockAnalysisSelection,
  analysisMethodPrompt,
  analysisMethodSelection,
} from '../plugins/dsh-redteam-results/lib/analysis-methods.js'
import {
  indexKnowledgeEntry,
  searchKnowledgeIndex,
  readKnowledgeIndexRef,
} from '../plugins/dsh-redteam-results/lib/knowledge-index.js'

const store = openStore(':memory:')
const home = mkdtempSync(join(tmpdir(), 'saker-v03-'))
let failed = 0
const test = async (name, fn) => {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) }
}

try {
  const method = saveAnalysisMethod(store, {
    title: 'Atlas 适用性核查',
    bodyMarkdown: [
      '## 适用范围',
      'Atlas Gateway 4.0 至 4.2，且启用 legacy-auth。',
      '## 判断依据',
      '先读发行清单和配置快照；预发与生产分别给出已核、未知和缺失。',
      '## 结论落档',
      '适用性写在发现之前；没有生产版本时只写「生产版本未记录」。',
    ].join('\n'),
    expectedVersion: 0,
  }, { ownerKey: 'personal' })

  await test('a selected method version reaches the first request with its exact body', () => {
    selectAnalysisMethod(store, 'v03-method-session', {
      mode: 'reference', methodRef: method.ref, expectedRevision: 0,
    })
    lockAnalysisSelection(store, 'v03-method-session', { messageId: 'v03-message-1', turn: 1 })
    const prompt = analysisMethodPrompt(store, 'v03-method-session')
    assert.match(prompt, /Atlas 适用性核查/)
    assert.match(prompt, /v1/)
    assert.match(prompt, /legacy-auth/)
    assert.match(prompt, /生产版本未记录/)
    const selection = analysisMethodSelection(store, 'v03-method-session')
    assert.equal(selection.selection.methodRef.id, method.id)
    assert.equal(selection.selection.methodRef.version, 1)
  })

  await test('a saved knowledge section can be located, read back exactly, and bound to its version', () => {
    const indexed = indexKnowledgeEntry({
      projectKey: 'v03-project',
      sourceId: 'atlas-advisory-1',
      title: 'Atlas Gateway 安全公告',
      sourceKind: 'advisory',
      sourceLabel: 'Atlas 官方公告',
      product: 'Atlas Gateway',
      version: '4.2',
      text: [
        '## 受影响版本',
        'Atlas Gateway 4.0 至 4.2 在启用 legacy-auth 时受影响。',
        '## 修复版本',
        '升级到 Atlas Gateway 4.2.3 或更高版本。',
        '## 生产判断',
        '生产清单未记录构建号时，适用性只能记为未知。',
      ].join('\n'),
    }, { home })
    assert.equal(indexed.sourceId, 'atlas-advisory-1')
    const searched = searchKnowledgeIndex('v03-project', { query: 'Atlas Gateway 4.2.3 修复版本 legacy-auth' }, { home })
    assert.equal(searched.status, 'hits')
    assert.ok(searched.rows.length > 0)
    const impactRow = searched.rows.find(row => /受影响/.test(row.section)) || searched.rows[0]
    const fixRow = searched.rows.find(row => /修复/.test(row.section)) || searched.rows[0]
    assert.equal(impactRow.title, 'Atlas Gateway 安全公告')
    assert.equal(impactRow.version, '4.2')
    const impact = readKnowledgeIndexRef(impactRow.ref, {}, { home, projectKey: 'v03-project' })
    assert.equal(impact.status, 'read')
    assert.match(impact.text, /legacy-auth/)
    assert.equal(impact.complete, true)
    assert.equal(impact.sourceId, 'atlas-advisory-1')
    const fix = readKnowledgeIndexRef(fixRow.ref, {}, { home, projectKey: 'v03-project' })
    assert.match(fix.text, /4\.2\.3/)
  })

  await test('without an explicit method or knowledge request the default recommendation still applies', () => {
    const selection = analysisMethodSelection(store, 'v03-default-session')
    assert.equal(selection.nextChoice.mode, 'reference')
    assert.equal(selection.nextChoice.methodRef.id, 'wish-review')
    const prompt = analysisMethodPrompt(store, 'v03-default-session')
    assert.match(prompt, /Web 安全测试/)
    assert.match(prompt, /首选方法/)
    assert.doesNotMatch(prompt, /Atlas 适用性核查/)
    assert.doesNotMatch(prompt, /atlas-advisory-1/)
  })
} finally {
  store.close()
  rmSync(home, { recursive: true, force: true })
}

if (failed) {
  console.log('\n' + failed + ' V03 adoption checks failed')
  process.exitCode = 1
} else {
  console.log('V03 adoption checks passed')
}
