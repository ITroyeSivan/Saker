import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js'
import {
  createProductDocument, saveProductDocument, readProductDocument, listProductDocuments,
  reconcileProductDocumentRequest, setProductDocumentAccess, previewProductDocument, exportProductDocument,
} from '../plugins/dsh-redteam-results/lib/product-documents.js'
import {
  indexKnowledgeEntry, updateKnowledgeLifecycle, knowledgeDocumentSnapshot, listKnowledgeEntries,
} from '../plugins/dsh-redteam-results/lib/knowledge-index.js'
import {
  deleteKnowledgeSource, importKnowledgeText,
} from '../plugins/dsh-redteam-results/lib/competition-knowledge.js'
import { testTempRoot } from './lib/test-temp-root.mjs'

const root = mkdtempSync(join(testTempRoot(import.meta.url), 'saker-product-docs-'))
const dbPath = join(root, 'results.db')
const home = join(root, 'knowledge')
fs.mkdirSync(home, { recursive: true })
let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

try {
  const store = openStore(dbPath)
  const project = 'workspace:joint'
  const refs = [{ label: 'M1 报名表', sourceId: 'm1', revision: 1, date: '2026-03-01' }]
  const first = createProductDocument(store, project, {
    requestId: 'create-handoff-1',
    docId: 'handoff-qinghe',
    title: '青禾读书会交接单',
    body: 'R01 09:00 东厅 确认 24；R02 14:00 西厅 确认 16；R04 17:00 北厅 确认 8。合计 46。',
    status: 'needs_check',
    effectiveDate: '2026-03-01',
    sourceRefs: refs,
    pendingItems: ['核对 R02 场地更正', '确认 R03 是否取消'],
    changeNotes: ['首版 46 人'],
  })
  assert.equal(first.revision, 1)
  assert.equal(replayRequest('create-handoff-1', store, project), true)

  function replayRequest(requestId, db, key) {
    const result = reconcileProductDocumentRequest(db, key, requestId)
    return result.found === true && result.request?.action === 'create'
  }

  let current = readProductDocument(store, project, 'handoff-qinghe').document
  assert.equal(current.pendingOpen, 2)
  assert.match(current.preview, /版本：v1/)
  assert.match(current.preview, /来源引用/)
  assert.equal(listProductDocuments(store, project, { query: '青禾' }).total, 1)

  const save2 = saveProductDocument(store, project, 'handoff-qinghe', {
    requestId: 'save-handoff-2',
    baseRevision: 1,
    title: '青禾读书会交接单',
    body: 'R01 09:00 东厅 确认 24；R02 14:30 东厅 确认 16；R04 17:00 二楼阅览室 确认 8。合计 48。',
    status: 'needs_check',
    pendingItems: [{ id: 'R02', text: '确认 R02 场地更正', resolved: true }, { id: 'R03', text: '确认 R03 是否取消', resolved: false }],
    changeNotes: ['R02 改至 14:30 东厅', 'R04 改至二楼阅览室'],
    changeSummary: '周四最终确认',
  })
  assert.equal(save2.revision, 2)
  assert.equal(save2.idempotent, false)
  assert.deepEqual(save2.changedFields, ['body', 'pendingItems'])
  const replay = saveProductDocument(store, project, 'handoff-qinghe', {
    requestId: 'save-handoff-2',
    baseRevision: 1,
    title: '青禾读书会交接单',
    body: 'R01 09:00 东厅 确认 24；R02 14:30 东厅 确认 16；R04 17:00 二楼阅览室 确认 8。合计 48。',
    status: 'needs_check',
    pendingItems: [{ id: 'R02', text: '确认 R02 场地更正', resolved: true }, { id: 'R03', text: '确认 R03 是否取消', resolved: false }],
    changeNotes: ['R02 改至 14:30 东厅', 'R04 改至二楼阅览室'],
    changeSummary: '周四最终确认',
  })
  assert.equal(replay.idempotent, true)
  assert.equal(replay.revision, 2)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM saker_product_document_versions WHERE doc_id=?').get('handoff-qinghe').n, 2)
  assert.throws(() => saveProductDocument(store, project, 'handoff-qinghe', {
    requestId: 'save-handoff-2', baseRevision: 1, body: 'diff',
  }), error => error.code === 'request_conflict')

  // Two windows started at v2: A changes only the title, B only the body.
  const a = saveProductDocument(store, project, 'handoff-qinghe', {
    requestId: 'window-a-title', baseRevision: 2, title: '青禾读书会交接单（已核对）',
  })
  assert.equal(a.revision, 3)
  const b = saveProductDocument(store, project, 'handoff-qinghe', {
    requestId: 'window-b-body', baseRevision: 2, body: 'R01 09:00 东厅 确认 23；R02 14:30 东厅 确认 16；R04 17:00 二楼阅览室 确认 8。合计 47。',
    changeNotes: ['R01 递补 1 人'], changeSummary: '隔日更正',
  })
  assert.equal(b.revision, 4)
  assert.equal(readProductDocument(store, project, 'handoff-qinghe').document.title, '青禾读书会交接单（已核对）')
  assert.match(readProductDocument(store, project, 'handoff-qinghe').document.body, /合计 47/)
  assert.throws(() => saveProductDocument(store, project, 'handoff-qinghe', {
    requestId: 'window-b-title-conflict', baseRevision: 2, title: 'B 覆盖标题',
  }), error => error.code === 'revision_conflict' && error.conflictFields.includes('title'))

  const revBeforeDenied = readProductDocument(store, project, 'handoff-qinghe').document.revision
  setProductDocumentAccess(store, project, 'handoff-qinghe', { requestId: 'acl-1', canEdit: false })
  assert.equal(readProductDocument(store, project, 'handoff-qinghe').document.canEdit, false)
  assert.throws(() => saveProductDocument(store, project, 'handoff-qinghe', {
    requestId: 'readonly-save', baseRevision: revBeforeDenied, title: '不应写入',
  }), error => error.code === 'read_only')
  assert.equal(readProductDocument(store, project, 'handoff-qinghe').document.revision, revBeforeDenied)
  const stillReadable = previewProductDocument(store, project, 'handoff-qinghe')
  assert.equal(stillReadable.document.revision, revBeforeDenied)
  setProductDocumentAccess(store, project, 'handoff-qinghe', { requestId: 'acl-2', canEdit: true })
  const afterRestore = saveProductDocument(store, project, 'handoff-qinghe', {
    requestId: 'after-acl-restore', baseRevision: revBeforeDenied, changeNotes: ['恢复编辑后重新核对'],
    title: '青禾读书会交接单（最终）',
  })
  assert.equal(afterRestore.revision, revBeforeDenied + 1)

  const stale = previewProductDocument(store, project, 'handoff-qinghe')
  assert.equal(stale.snapshot.revision, afterRestore.revision)
  setProductDocumentAccess(store, project, 'handoff-qinghe', { requestId: 'acl-hide', canView: false })
  assert.throws(() => readProductDocument(store, project, 'handoff-qinghe'), error => error.code === 'access_denied')
  assert.throws(() => exportProductDocument(store, project, 'handoff-qinghe', { expectedDigest: stale.snapshot.digest }),
    error => error.code === 'access_denied')
  setProductDocumentAccess(store, project, 'handoff-qinghe', { requestId: 'acl-show', canView: true })
  const exported = exportProductDocument(store, project, 'handoff-qinghe', { expectedDigest: stale.snapshot.digest })
  assert.match(exported.text, /青禾读书会交接单（最终）/)
  assert.match(exported.text, /R01 09:00/)
  assert.equal(exported.revision, afterRestore.revision)
  assert.throws(() => exportProductDocument(store, project, 'handoff-qinghe', { expectedDigest: 'old-digest' }),
    error => error.code === 'stale_preview')

  // Every mutation before this point survives process/store reopen.
  store.close()
  const reopened = openStore(dbPath)
  const persisted = readProductDocument(reopened, project, 'handoff-qinghe').document
  assert.equal(persisted.revision, afterRestore.revision)
  assert.match(persisted.preview, /恢复编辑后重新核对/)
  reopened.close()

  // Knowledge lifecycle: effective date, supersedes, correction, pending, withdraw and permission.
  indexKnowledgeEntry({
    projectKey: '__public__', visibility: 'global', sourceId: 'notice-1',
    title: '同名公告', product: '青禾', version: '1', applicability: 'applicable',
    sourceDate: '2026-03-01', text: '旧公告：周二南厅；相同编号必须保留。',
  }, { home })
  indexKnowledgeEntry({
    projectKey: '__public__', visibility: 'global', sourceId: 'notice-2',
    title: '同名公告', product: '青禾', version: '1', applicability: 'applicable',
    sourceDate: '2026-03-02', text: '更正：周四北厅；旧公告已被取代。',
  }, { home })
  const effective = updateKnowledgeLifecycle('__public__', 'notice-2', {
    effectiveDate: '2026-03-02', supersedes: 'notice-1', correctionNote: '负责人周三更正',
  }, { home, visibility: 'global' })
  assert.equal(effective.lifecycle.state, 'current')
  assert.equal(effective.lifecycle.supersedes, 'notice-1')
  const oldSnapshot = knowledgeDocumentSnapshot('__public__', 'notice-1', { home, visibility: 'global' })
  assert.equal(oldSnapshot.metadata.lifecycle.supersededBy, 'notice-2')
  const oldRead = updateKnowledgeLifecycle('__public__', 'notice-1', {}, { home, visibility: 'global' })
  assert.equal(oldRead.lifecycle.state, 'superseded')
  assert.equal(oldRead.lifecycle.usable, false)
  const rows = listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
  assert.equal(rows.find(row => row.sourceId === 'notice-1').lifecycle.state, 'superseded')
  assert.equal(rows.find(row => row.sourceId === 'notice-2').lifecycle.state, 'current')
  const pending = updateKnowledgeLifecycle('__public__', 'notice-2', { insufficient: true }, { home, visibility: 'global' })
  assert.equal(pending.lifecycle.state, 'needs_check')
  assert.equal(pending.lifecycle.authoritative, false)
  const withdrawn = updateKnowledgeLifecycle('__public__', 'notice-2', { withdrawn: true }, { home, visibility: 'global' })
  assert.equal(withdrawn.lifecycle.state, 'withdrawn')
  assert.equal(withdrawn.lifecycle.usable, false)
  assert.throws(() => updateKnowledgeLifecycle('__public__', 'notice-2', { effectiveDate: 'not-a-date' }, { home, visibility: 'global' }),
    error => error.code === 'invalid_field')
  const readOnly = updateKnowledgeLifecycle('__public__', 'notice-1', { readOnly: true }, { home, visibility: 'global' })
  assert.equal(readOnly.lifecycle.readOnly, true)
  assert.equal(knowledgeDocumentSnapshot('__public__', 'notice-1', { home, visibility: 'global' }).text, '旧公告：周二南厅；相同编号必须保留。')

  const lifecycleStore = openStore(join(root, 'knowledge-restore.db'))
  await importKnowledgeText(lifecycleStore, 'lifecycle-session', {
    projectKey: '__public__', visibility: 'global', sourceId: 'restore-notice',
    title: '受限公告', text: '旧原文', withdrawn: true,
    metadata: { withdrawn: true, lifecycle: { withdrawn: true, effectiveDate: '2026-03-02', correctionNote: '受限资料' } },
  })
  deleteKnowledgeSource(lifecycleStore, 'lifecycle-session', 'restore-notice')
  await importKnowledgeText(lifecycleStore, 'lifecycle-session', {
    projectKey: '__public__', visibility: 'global', sourceId: 'restore-notice',
    title: '受限公告（重新授权）', text: '恢复访问后的最新正文', withdrawn: false,
    metadata: { withdrawn: false, lifecycle: { withdrawn: false, effectiveDate: '2026-03-03', correctionNote: '恢复访问后最新值' } },
  })
  const restoredRow = listKnowledgeEntries('__public__', { visibility: 'global' }).rows
    .find(row => row.sourceId === 'restore-notice')
  assert.equal(restoredRow.withdrawn, false)
  assert.equal(restoredRow.lifecycle.withdrawn, false)
  assert.equal(restoredRow.lifecycle.state, 'current')
  assert.equal(restoredRow.lifecycle.usable, true)
  const restoredSnapshot = knowledgeDocumentSnapshot('__public__', 'restore-notice', { visibility: 'global' })
  assert.equal(restoredSnapshot.withdrawn, false)
  assert.equal(restoredSnapshot.metadata.lifecycle.withdrawn, false)
  assert.equal(restoredSnapshot.metadata.announcement.withdrawn, false)
  lifecycleStore.close()

  // The HTTP dispatch path must allow ordinary (non-pentest) sessions for handoff documents.
  const dispatchStore = openStore(':memory:')
  const ctx = {
    sessions: { get: id => id === 'ordinary-session' ? { id, header: { agentPreset: 'standard' } } : undefined },
    tools: { guard() {} }, web: {},
  }
  const created = await dispatch(ctx, dispatchStore, 'product.docs.create', {
    sessionId: 'ordinary-session', requestId: 'dispatch-create-1', docId: 'dispatch-doc',
    title: '普通会话交接', body: '第一版', pendingItems: ['待核一项'],
  })
  assert.equal(created.revision, 1)
  const listed = await dispatch(ctx, dispatchStore, 'product.docs.list', { sessionId: 'ordinary-session' })
  assert.equal(listed.total, 1)
  const saved = await dispatch(ctx, dispatchStore, 'product.docs.save', {
    sessionId: 'ordinary-session', requestId: 'dispatch-save-1', docId: 'dispatch-doc',
    baseRevision: 1, body: '第二版', changeNotes: ['补充第二版'],
  })
  assert.equal(saved.revision, 2)
  const preview = await dispatch(ctx, dispatchStore, 'product.docs.preview', {
    sessionId: 'ordinary-session', docId: 'dispatch-doc', expectedDigest: saved.digest,
  })
  assert.match(preview.preview, /第二版/)
  const dispatchExport = await dispatch(ctx, dispatchStore, 'product.docs.download', {
    sessionId: 'ordinary-session', docId: 'dispatch-doc', expectedDigest: saved.digest,
  })
  assert.match(dispatchExport.text, /补充第二版/)
  const publicLifecycle = await dispatch(ctx, dispatchStore, 'knowledge.lifecycle', {
    sourceId: 'dispatch-public', scope: 'public', visibility: 'global',
    patch: { effectiveDate: '2026-03-01', insufficient: true },
  }).catch(error => error)
  assert.equal(publicLifecycle.code, 'source_not_found')
  dispatchStore.close()

  // The mounted editor must round-trip source revisions and pending metadata,
  // and submit only fields that actually changed so a concurrent edit to a
  // different field merges instead of becoming a false conflict.
  const clientSource = fs.readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
  const extract = (start, end) => {
    const left = clientSource.indexOf(start)
    const right = clientSource.indexOf(end, left + start.length)
    assert(left >= 0 && right > left && clientSource.indexOf(start, left + start.length) < 0, 'editor helper changed: ' + start)
    return clientSource.slice(left, right)
  }
  const helpers = extract('function handoffLines(', 'function handoffRequestId(')
    + extract('function editorOf(doc){', 'function openDocument(row){')
    + extract('function parseEditorPayload(current){', 'function afterSaved(')
  const editorDoc = {
    docId: 'editor-roundtrip', title: '原交接单', body: '原正文', status: 'active',
    effectiveDate: '2026-03-01', supersedes: '',
    sourceRefs: [{ label: '核验来源', sourceId: 'M5', revision: 7, date: '2026-03-04', note: '已核' }],
    pendingItems: [{ id: 'R02', text: '确认场地', resolved: true, resolvedAt: '2026-03-04', note: '已核对' }],
    revision: 3,
  }
  const metadata = JSON.parse(vm.runInNewContext(
    helpers + '; JSON.stringify({refs:handoffSourceRefs(handoffSourceText(doc.sourceRefs),doc.sourceRefs), pending:handoffPendingItems(handoffPendingText(doc.pendingItems),doc.pendingItems)})',
    { doc: structuredClone(editorDoc) }, { timeout: 1000 }))
  assert.deepEqual(metadata.refs, editorDoc.sourceRefs)
  assert.deepEqual(metadata.pending, editorDoc.pendingItems)
  const replaced = JSON.parse(vm.runInNewContext(
    helpers + "; JSON.stringify(handoffSourceRefs('新来源 | M9 | 2026-03-04', doc.sourceRefs))",
    { doc: structuredClone(editorDoc) }, { timeout: 1000 }))
  assert.equal(replaced[0].revision, null, 'replacing a source must not inherit the old source revision')
  const edited = JSON.parse(vm.runInNewContext(
    helpers + '; const input=editorOf(doc); input.title="新标题"; JSON.stringify(parseEditorPayload(input))',
    { doc: structuredClone(editorDoc) }, { timeout: 1000 }))
  assert.equal(edited.title, '新标题')
  assert(!Object.prototype.hasOwnProperty.call(edited, 'body'), 'unchanged body must stay out of the patch')
  assert(!Object.prototype.hasOwnProperty.call(edited, 'sourceRefs'))
  assert(!Object.prototype.hasOwnProperty.call(edited, 'pendingItems'))
  const editorStore = openStore(':memory:')
  try {
    createProductDocument(editorStore, project, { ...editorDoc, requestId: 'editor-create-1' })
    saveProductDocument(editorStore, project, editorDoc.docId, {
      requestId: 'editor-concurrent-body', baseRevision: 1, body: '另一窗口更新的正文',
    })
    const merged = saveProductDocument(editorStore, project, editorDoc.docId, {
      ...edited, requestId: 'editor-title-only', baseRevision: 1,
    })
    assert.equal(merged.revision, 3)
    assert.deepEqual(merged.changedFields, ['title'])
    const persisted = readProductDocument(editorStore, project, editorDoc.docId).document
    assert.equal(persisted.title, '新标题')
    assert.equal(persisted.body, '另一窗口更新的正文')
    assert.deepEqual(persisted.sourceRefs, editorDoc.sourceRefs)
    assert.deepEqual(persisted.pendingItems, editorDoc.pendingItems)
  } finally { editorStore.close() }
} finally {
  try { rmSync(root, { recursive: true, force: true }) } catch { /* windows lock is reported when cleanup fails */ }
}

console.log(failed ? failed + ' product document checks failed' : 'ok   product document checks passed')
process.exitCode = failed ? 1 : 0
