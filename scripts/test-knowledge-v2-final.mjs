import './test-home-isolation.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import {
  importKnowledgePackage, previewKnowledgePackage, previewKnowledgePackageRollback,
  resolveKnowledgePackageBatch, rollbackKnowledgePackageBatch,
} from '../plugins/dsh-redteam-results/lib/knowledge-packages.js'
import {
  deleteKnowledgeEntry, getKnowledgePackageBatch, indexKnowledgeEntry, knowledgeDocumentSnapshot,
  knowledgeOperationReceipt, knowledgeSchemaAudit, listKnowledgeBatchItems, listKnowledgeEntries, searchKnowledgeIndex,
  listKnowledgePackageBatchesPage, listKnowledgePackageImports, saveKnowledgePackageBatch,
} from '../plugins/dsh-redteam-results/lib/knowledge-index.js'
import {
  compareKnowledgeRecords, normalizeKnowledgeDate, normalizeKnowledgeRecord,
} from '../plugins/dsh-redteam-results/lib/knowledge-records.js'

const root = path.resolve(import.meta.dirname, '..')
const casesRoot = fs.mkdtempSync(path.join(process.env.DSH_HOME, 'knowledge-v2-final-'))
const sha = value => createHash('sha256').update(value).digest('hex')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}
function zip(entries) {
  const locals = [], centrals = []
  let offset = 0
  for (const [name, content] of entries) {
    const nameBuffer = Buffer.from(name), data = Buffer.from(content), crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6)
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuffer.length, 26)
    locals.push(local, nameBuffer, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6)
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBuffer.length, 28); central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuffer)
    offset += local.length + nameBuffer.length + data.length
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}
function packageOf(items, manifest = {}) {
  const files = [], contents = []
  items.forEach((item, index) => {
    const body = item.body ?? `Body ${index}\n`
    const relative = item.path || `entries/${index}.md`
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body)
    files.push([relative, bytes])
    contents.push({
      path: relative, sha256: sha(bytes), sourceId: item.sourceId || `v2:${index}`,
      identifier: item.identifier || 'CVE-2026-90001', title: item.title || `Entry ${index}`,
      sourceLabel: item.sourceLabel || 'Source A', product: item.product ?? 'Demo',
      version: item.version ?? '1.0', conditions: item.conditions ?? 'same',
      applicability: item.applicability ?? 'unknown', ...item.extra,
    })
  })
  files.unshift(['manifest.json', JSON.stringify({
    formatVersion: 1, publisher: 'V2 Fixture', packageVersion: '1', license: 'Internal test',
    contents, ...manifest,
  })])
  return zip(files)
}
function caseHome(name) {
  const home = path.join(casesRoot, name)
  fs.mkdirSync(home, { recursive: true })
  return home
}
function previewAndImport(home, buffer, extra = {}) {
  const preview = previewKnowledgePackage(buffer, { home })
  const result = importKnowledgePackage(buffer, {
    home, expectedTargetKey: preview.targetKey, expectedPackageDigest: preview.packageDigest,
    expectedIndexRevision: preview.indexRevision, acknowledgeRejected: true, ...extra,
  })
  return { preview, result }
}

let checks = 0
const ok = label => { checks += 1; console.log('ok ' + label) }
async function test(label, run) {
  try { await run(); ok(label) }
  catch (error) { console.error('FAIL ' + label + ': ' + (error.stack || error)); process.exitCode = 1 }
}

await test('P1 projection covers business fields, preserves date precision, and ignores derived conflicts', async () => {
  const home = caseHome('projection')
  const base = packageOf([{
    sourceId: 'p:1', title: 'Alpha', body: 'body one', product: 'Demo', version: '1.0',
    sourceLabel: 'Source A', extra: { sourceUrl: 'https://example.invalid/a', publishedAt: '2026-12-15' },
  }])
  previewAndImport(home, base)
  let snap = knowledgeDocumentSnapshot('__public__', 'p:1', { home, visibility: 'global' })
  assert.equal(snap.sourceDate, '2026-12-15')
  assert.equal(snap.announcement?.publishedAt, undefined)
  assert.equal(snap.metadata.announcement.publishedAt, '2026-12-15')

  const titleOnly = packageOf([{
    sourceId: 'p:1', title: 'Beta', body: 'body one', product: 'Demo', version: '1.0',
    sourceLabel: 'Source A', extra: { sourceUrl: 'https://example.invalid/a', publishedAt: '2026-12-15' },
  }])
  assert.equal(previewKnowledgePackage(titleOnly, { home }).counts.update, 1)
  const manifestExtra = packageOf([{
    sourceId: 'p:1', title: 'Alpha', body: 'body one', product: 'Demo', version: '1.0',
    sourceLabel: 'Source A', extra: { sourceUrl: 'https://example.invalid/a', publishedAt: '2026-12-15' },
  }], { reviewerNote: 'v1' })
  assert.equal(previewKnowledgePackage(manifestExtra, { home }).counts.update, 1)

  const conflictHome = caseHome('projection-conflict')
  const a = packageOf([{
    sourceId: 'c:a', identifier: 'CVE-2026-91001', title: 'A', body: 'a', product: 'Widget',
    version: '1.0', conditions: 'default', applicability: 'applicable', sourceLabel: 'A',
  }])
  const b = packageOf([{
    sourceId: 'c:b', identifier: 'CVE-2026-91001', title: 'B', body: 'b', product: 'Widget',
    version: '1.0', conditions: 'default', applicability: 'not-applicable', sourceLabel: 'B',
  }])
  previewAndImport(conflictHome, a)
  previewAndImport(conflictHome, b)
  const afterDerived = previewKnowledgePackage(a, { home: conflictHome })
  assert.equal(afterDerived.counts.same, 1)

  const legacy = normalizeKnowledgeRecord({
    projectKey: 'demo', visibility: 'project', sourceId: 'legacy:1', title: 'Legacy', text: 'legacy body',
    applicability: 'applicable', metadata: { conditions: 'manual' },
  })
  assert.equal(legacy.projection.legacyUnverified, true)
  assert.equal(normalizeKnowledgeDate('2026-12-15'), '2026-12-15')
})

await test('P2 validation rejects overlong fields instead of truncating and partial updates preserve omitted fields', async () => {
  const home = caseHome('validation')
  const bad = packageOf([{ sourceId: 'bad:title', title: 'x'.repeat(241), body: 'valid body' }])
  const preview = previewKnowledgePackage(bad, { home })
  assert.equal(preview.counts.rejected, 1)
  assert.match(preview.rows[0].reasons.join(' '), /超过允许长度|field_too_long/)
  assert.throws(() => indexKnowledgeEntry({
    projectKey: 'demo', visibility: 'project', sourceId: 'bad:title', title: 'x'.repeat(241), text: 'body',
  }, { home }), error => error.code === 'field_too_long')
  assert.equal(listKnowledgeEntries('demo', { home, visibility: 'project' }).rows.length, 0)

  indexKnowledgeEntry({
    projectKey: 'demo', visibility: 'project', sourceId: 'partial:1', title: 'Original', text: 'Body',
    sourceLabel: 'Manual', product: 'Product', version: '1.0', sourceDate: '2026-12-15',
    metadata: { custom: { keep: true } },
  }, { home })
  indexKnowledgeEntry({
    projectKey: 'demo', visibility: 'project', sourceId: 'partial:1', title: 'Renamed',
  }, { home })
  const snap = knowledgeDocumentSnapshot('demo', 'partial:1', { home, visibility: 'project' })
  assert.equal(snap.title, 'Renamed')
  assert.equal(snap.text, 'Body')
  assert.equal(snap.product, 'Product')
  assert.equal(snap.version, '1.0')
  assert.equal(snap.sourceDate, '2026-12-15')
  assert.equal(snap.metadata.custom.keep, true)
  assert.equal(snap.revision, 2)
})

await test('P3 repeated same import does not refresh success time or create a batch', async () => {
  const home = caseHome('same-time')
  const buffer = packageOf([{ sourceId: 's:1', title: 'Same', body: 'same body' }])
  const first = previewAndImport(home, buffer)
  assert.equal(first.result.imported, 1)
  const before = listKnowledgePackageImports({ home, visibility: 'global' })[0]
  assert(before.importedAt)
  await sleep(20)
  const second = previewAndImport(home, buffer)
  assert.equal(second.result.imported, 0)
  assert.equal(second.result.batchId, '')
  assert.equal(second.result.outcome, 'unchanged')
  const after = listKnowledgePackageImports({ home, visibility: 'global' })[0]
  assert.equal(after.importedAt, before.importedAt)
  assert.equal(after.lastSuccessAt, before.lastSuccessAt)
  assert.equal(listKnowledgePackageBatchesPage('__public__', { home, visibility: 'global' }).rows.length, 1)
})

await test('P4 manual deletion requires explicit restore confirmation and rollback preserves the deleted baseline', async () => {
  const home = caseHome('restore')
  const buffer = packageOf([{ sourceId: 'r:1', title: 'Restore', body: 'restored body' }])
  previewAndImport(home, buffer)
  deleteKnowledgeEntry('__public__', 'r:1', { home, visibility: 'global' })
  const preview = previewKnowledgePackage(buffer, { home })
  assert.equal(preview.rows[0].action, 'new')
  assert.equal(preview.rows[0].restoreDeleted, true)
  assert.equal(preview.counts.restoreDeleted, 1)
  assert.throws(() => importKnowledgePackage(buffer, {
    home, expectedTargetKey: preview.targetKey, expectedPackageDigest: preview.packageDigest,
    expectedIndexRevision: preview.indexRevision,
  }), error => error.code === 'package_restore_confirmation_required')
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows.length, 0)
  const restored = importKnowledgePackage(buffer, {
    home, expectedTargetKey: preview.targetKey, expectedPackageDigest: preview.packageDigest,
    expectedIndexRevision: preview.indexRevision, confirmRestoreDeleted: true,
  })
  assert.equal(restored.imported, 1)
  const rolled = rollbackKnowledgePackageBatch(restored.batchId, { home })
  assert.equal(rolled.outcome, 'complete')
  assert.equal(rolled.removed, 1)
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows.length, 0)
  const again = previewKnowledgePackage(buffer, { home })
  assert.equal(again.rows[0].restoreDeleted, true)
  const fresh = packageOf([{ sourceId: 'r:2', title: 'Fresh', body: 'fresh body' }])
  const freshImport = previewAndImport(home, fresh)
  rollbackKnowledgePackageBatch(freshImport.result.batchId, { home })
  const freshAgain = previewKnowledgePackage(fresh, { home })
  assert.equal(freshAgain.rows[0].action, 'new')
  assert.equal(freshAgain.rows[0].restoreDeleted, false)
  const freshReimport = previewAndImport(home, fresh)
  assert.equal(freshReimport.result.imported, 1)
})

await test('P5 rollback preview detects a changed read set before any mutation', async () => {
  const home = caseHome('preview-stale')
  const buffer = packageOf([{ sourceId: 'st:1', title: 'Stale', body: 'first body' }])
  const imported = previewAndImport(home, buffer)
  const preview = previewKnowledgePackageRollback(imported.result.batchId, { home })
  assert.equal(preview.recoverable, 1)
  assert.match(preview.previewId, /^[a-f0-9]{64}$/)
  assert.equal(preview.items[0].plannedAction, 'remove')
  indexKnowledgeEntry({
    projectKey: '__public__', visibility: 'global', sourceId: 'st:1', title: 'User edit', text: 'user body',
  }, { home })
  assert.throws(() => rollbackKnowledgePackageBatch(imported.result.batchId, {
    home, previewId: preview.previewId, requirePreview: true, operationId: 'op-stale',
  }), error => error.code === 'stale_preview')
  const current = knowledgeDocumentSnapshot('__public__', 'st:1', { home, visibility: 'global' })
  assert.match(current.text, /user body/)
  assert.equal(getKnowledgePackageBatch(imported.result.batchId, { home }).state, 'completed')
})

await test('P6 rollback blocks by default on conflicts, supports partial only after confirmation, and receipts replay', async () => {
  const home = caseHome('partial')
  const buffer = packageOf([
    { sourceId: 'p6:a', title: 'A', body: 'a' },
    { sourceId: 'p6:b', title: 'B', body: 'b' },
  ])
  const imported = previewAndImport(home, buffer)
  indexKnowledgeEntry({ projectKey: '__public__', visibility: 'global', sourceId: 'p6:a', title: 'A edited', text: 'edited' }, { home })
  const p1 = previewKnowledgePackageRollback(imported.result.batchId, { home })
  assert.equal(p1.recoverable, 1)
  assert.equal(p1.conflicts.length, 1)
  assert.equal(p1.canPartial, true)
  const blocked = rollbackKnowledgePackageBatch(imported.result.batchId, {
    home, previewId: p1.previewId, requirePreview: true, operationId: 'op-p6-blocked',
  })
  assert.equal(blocked.outcome, 'blocked')
  assert.equal(blocked.restored, 0)
  assert.equal(blocked.removed, 0)
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows.length, 2)
  const p2 = previewKnowledgePackageRollback(imported.result.batchId, { home })
  const partial = rollbackKnowledgePackageBatch(imported.result.batchId, {
    home, previewId: p2.previewId, requirePreview: true, operationId: 'op-p6-partial', allowPartial: true,
  })
  assert.equal(partial.outcome, 'partial')
  assert.equal(partial.restored + partial.removed + partial.unchanged + partial.blocked, partial.included)
  assert.equal(partial.conflicts.length, 1)
  const visible = listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
  assert.equal(visible.length, 1)
  assert.equal(visible[0].sourceId, 'p6:a')
  assert.match(visible[0].title, /A edited/)
  const receipt = knowledgeOperationReceipt('__public__', 'global', 'op-p6-partial', { home })
  assert.equal(receipt.status, 'partial')
  assert.equal(receipt.result.removed, 1)
  const receiptFile = path.join(home, 'index-v1.db')
  assert(fs.existsSync(receiptFile))
  assert.equal(knowledgeOperationReceipt('__public__', 'global', 'op-p6-partial', { home }).result.outcome, 'partial')
  const replayedPartial = rollbackKnowledgePackageBatch(imported.result.batchId, {
    home, previewId: p2.previewId, requirePreview: true, operationId: 'op-p6-partial', allowPartial: true,
  })
  assert.equal(replayedPartial.replayed, true)
  assert.equal(replayedPartial.removed, 1)
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows.length, 1)
  const other = packageOf([{ sourceId: 'p6:other', title: 'Other', body: 'other' }])
  const otherImport = previewAndImport(home, other)
  assert.throws(() => rollbackKnowledgePackageBatch(otherImport.result.batchId, {
    home, operationId: 'op-p6-partial',
  }), error => error.code === 'operation_mismatch')
})

await test('P7 batch snapshots live in SQLite with verified immutable content and corruption blocks rollback', async () => {
  const home = caseHome('snapshot')
  indexKnowledgeEntry({
    projectKey: '__public__', visibility: 'global', sourceId: 'sn:1', title: 'Prior', text: 'prior content',
  }, { home })
  const buffer = packageOf([{ sourceId: 'sn:1', title: 'Post', body: 'post content' }])
  const imported = previewAndImport(home, buffer)
  const items = listKnowledgeBatchItems(imported.result.batchId, { home, projectKey: '__public__', visibility: 'global' })
  assert.equal(items.length, 1)
  assert.equal(items[0].priorExisted, true)
  assert(items[0].priorContentPath)
  assert.equal(sha(Buffer.from(fs.readFileSync(items[0].priorContentPath, 'utf8'), 'utf8')), items[0].priorDigest)
  fs.writeFileSync(items[0].priorContentPath, 'tampered snapshot')
  const preview = previewKnowledgePackageRollback(imported.result.batchId, { home })
  assert.equal(preview.outcome, 'blocked')
  assert.equal(preview.conflicts[0].reason, 'snapshot-corrupt')
  const blocked = rollbackKnowledgePackageBatch(imported.result.batchId, {
    home, operationId: 'op-snapshot-blocked',
  })
  assert.equal(blocked.outcome, 'blocked')
  assert.match(knowledgeDocumentSnapshot('__public__', 'sn:1', { home, visibility: 'global' }).text, /post content/)
  const blockedReceipt = knowledgeOperationReceipt('__public__', 'global', 'op-snapshot-blocked', { home })
  assert.equal(blockedReceipt.status, 'blocked')
  assert.equal(blockedReceipt.result.conflicts[0].reason, 'snapshot-corrupt')
  assert.equal(getKnowledgePackageBatch(imported.result.batchId, { home }).state, 'rollback_conflict')
  const replayed = rollbackKnowledgePackageBatch(imported.result.batchId, {
    home, operationId: 'op-snapshot-blocked',
  })
  assert.equal(replayed.replayed, true)
  assert.equal(replayed.outcome, 'blocked')
})

await test('P8 batch pagination is stable across 52 rows, same timestamps, filters, and concurrent insertion', async () => {
  const home = caseHome('pagination')
  for (let index = 0; index < 52; index += 1) {
    saveKnowledgePackageBatch({
      batchId: 'kpb-page-' + String(index).padStart(4, '0'),
      packageDigest: sha('pkg-' + index), projectKey: '__public__', visibility: 'global', scope: 'public',
      state: index === 51 ? 'needs_review' : 'completed', total: 1, succeeded: 1, failed: 0,
      snapshotPath: '', createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
      record: { publisher: 'Pager', packageVersion: '1' },
    }, { home })
  }
  const ids = new Set()
  let cursor = ''
  const sizes = []
  for (let page = 0; page < 10; page += 1) {
    const result = listKnowledgePackageBatchesPage('__public__', {
      home, visibility: 'global', limit: 20, cursor,
    })
    sizes.push(result.rows.length)
    for (const row of result.rows) ids.add(row.batchId)
    cursor = result.nextCursor
    if (!cursor) break
  }
  assert.deepEqual(sizes, [20, 20, 12])
  assert.equal(ids.size, 52)
  const first = listKnowledgePackageBatchesPage('__public__', { home, visibility: 'global', limit: 20 })
  saveKnowledgePackageBatch({
    batchId: 'kpb-page-new', packageDigest: sha('new'), projectKey: '__public__', visibility: 'global',
    scope: 'public', state: 'completed', total: 0, succeeded: 0, failed: 0, snapshotPath: '',
    createdAt: '2026-12-15T00:00:01.000Z', updatedAt: '2026-12-15T00:00:01.000Z', record: {},
  }, { home })
  assert.throws(() => listKnowledgePackageBatchesPage('__public__', {
    home, visibility: 'global', limit: 20, cursor: first.nextCursor,
  }), error => error.code === 'stale_cursor')
  const filtered = listKnowledgePackageBatchesPage('__public__', {
    home, visibility: 'global', limit: 20, state: 'needs_review',
  })
  assert.equal(filtered.rows.length, 1)
  assert.equal(filtered.rows[0].batchId, 'kpb-page-0051')
})

await test('P8b pagination matrix covers 0/1/19/20/21/50/51/100/101 and rejects cross-scope or filtered stale cursors', async () => {
  for (const count of [0, 1, 19, 20, 21, 50, 51, 100, 101]) {
    const home = caseHome('pagination-matrix-' + count)
    for (let index = 0; index < count; index += 1) {
      saveKnowledgePackageBatch({
        batchId: 'kpb-matrix-' + String(index).padStart(4, '0'),
        packageDigest: sha('matrix-' + count + '-' + index),
        projectKey: '__public__', visibility: 'global', scope: 'public',
        state: 'completed', total: 1, succeeded: 1, failed: 0, snapshotPath: '',
        createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', record: {},
      }, { home })
    }
    const seen = new Set()
    const sizes = []
    let cursor = ''
    for (let guard = 0; guard < 20; guard += 1) {
      const page = listKnowledgePackageBatchesPage('__public__', {
        home, visibility: 'global', limit: 20, cursor,
      })
      sizes.push(page.rows.length)
      for (const row of page.rows) {
        assert.equal(seen.has(row.batchId), false, `duplicate batch ${row.batchId} at ${count}`)
        seen.add(row.batchId)
      }
      cursor = page.nextCursor
      if (!cursor) break
    }
    const expected = []
    for (let left = count; left > 0; left -= 20) expected.push(Math.min(20, left))
    if (count === 0) expected.push(0)
    assert.deepEqual(sizes, expected, `page sizes for ${count}`)
    assert.equal(seen.size, count)
  }

  const home = caseHome('pagination-cursor-scope')
  for (let index = 0; index < 25; index += 1) {
    saveKnowledgePackageBatch({
      batchId: 'kpb-scope-' + String(index).padStart(4, '0'),
      packageDigest: sha('scope-' + index), projectKey: '__public__', visibility: 'global', scope: 'public',
      state: index % 2 ? 'needs_review' : 'completed', total: 1, succeeded: 1, failed: 0, snapshotPath: '',
      createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', record: {},
    }, { home })
  }
  saveKnowledgePackageBatch({
    batchId: 'kpb-scope-project', packageDigest: sha('scope-project'),
    projectKey: 'project-a', visibility: 'project', scope: 'project-a', state: 'completed',
    total: 1, succeeded: 1, failed: 0, snapshotPath: '',
    createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z', record: {},
  }, { home })
  const first = listKnowledgePackageBatchesPage('__public__', { home, visibility: 'global', limit: 20 })
  assert.throws(() => listKnowledgePackageBatchesPage('project-a', {
    home, visibility: 'project', limit: 20, cursor: first.nextCursor,
  }), error => error.code === 'stale_cursor')
  assert.throws(() => listKnowledgePackageBatchesPage('__public__', {
    home, visibility: 'global', limit: 20, cursor: first.nextCursor, state: 'needs_review',
  }), error => error.code === 'stale_cursor')
})

await test('P9 interrupted batches preserve attempts and need explicit exception resolution without recreating deletions', async () => {
  const home = caseHome('resolve')
  const buffer = packageOf([
    { sourceId: 'rv:1', title: 'One', body: 'one' },
    { sourceId: 'rv:2', title: 'Two', body: 'two' },
  ])
  const preview = previewKnowledgePackage(buffer, { home })
  let failure
  try {
    importKnowledgePackage(buffer, {
      home, expectedTargetKey: preview.targetKey, expectedPackageDigest: preview.packageDigest,
      expectedIndexRevision: preview.indexRevision,
      beforeRowImport(row) { if (row.sourceId === 'rv:2') throw new Error('stop second row') },
    })
  } catch (error) { failure = error }
  assert.equal(failure.code, 'package_import_incomplete')
  assert.equal(failure.succeeded, 1)
  const interruptedBatch = getKnowledgePackageBatch(failure.batchId, { home })
  assert.equal(interruptedBatch.failed, 1)
  assert.equal(interruptedBatch.unprocessed, 0)
  deleteKnowledgeEntry('__public__', 'rv:1', { home, visibility: 'global' })
  const retryPreview = previewKnowledgePackage(buffer, { home })
  const failedHistory = listKnowledgePackageImports({ home, visibility: 'global', limit: 20 })
    .find(row => row.packageDigest === retryPreview.packageDigest)
  assert.equal(failedHistory.status, 'incomplete')
  await sleep(10)
  const retry = importKnowledgePackage(buffer, {
    home, expectedTargetKey: retryPreview.targetKey, expectedPackageDigest: retryPreview.packageDigest,
    expectedIndexRevision: retryPreview.indexRevision,
  })
  assert.equal(retry.batchState, 'needs_review')
  assert.equal(retry.imported, 0)
  assert.equal(retry.unprocessed, 1)
  const batch = getKnowledgePackageBatch(failure.batchId, { home })
  assert(batch.attempts.length >= 1)
  assert.equal(batch.needsReview, 1)
  assert.equal(batch.unprocessed, 1)
  const reviewHistory = listKnowledgePackageImports({ home, visibility: 'global', limit: 20 })
    .find(row => row.packageDigest === retryPreview.packageDigest)
  assert.equal(reviewHistory.status, 'needs_review')
  assert.equal(reviewHistory.counts.unprocessed, 1)
  assert(reviewHistory.lastAttemptAt > failedHistory.lastAttemptAt)
  await sleep(10)
  const resolved = resolveKnowledgePackageBatch(failure.batchId, { home, action: 'keep_personal' })
  assert.equal(resolved.state, 'completed_with_exceptions')
  assert.equal(resolved.unprocessed, 1)
  const resolvedBatch = getKnowledgePackageBatch(failure.batchId, { home })
  assert.equal(resolvedBatch.unprocessed, 1)
  const resolvedHistory = listKnowledgePackageImports({ home, visibility: 'global', limit: 20 })
    .find(row => row.packageDigest === retryPreview.packageDigest)
  assert.equal(resolvedHistory.status, 'completed_with_exceptions')
  assert.equal(resolvedHistory.counts.unprocessed, 1)
  assert(resolvedHistory.lastAttemptAt > reviewHistory.lastAttemptAt)
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' })
    .rows.some(row => row.sourceId === 'rv:1'), false)
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' })
    .rows.some(row => row.sourceId === 'rv:2'), false)
})

await test('P10 legacy import migration rebuilds scoped history, isolates unresolved rows, and is idempotent', async () => {
  const home = caseHome('migration')
  knowledgeSchemaAudit({ home })
  const db = new DatabaseSync(path.join(home, 'index-v1.db'))
  db.prepare('DELETE FROM knowledge_index_meta').run()
  db.prepare('DELETE FROM knowledge_package_scope_imports').run()
  db.prepare('DELETE FROM knowledge_package_legacy_unresolved').run()
  const oldInsert = db.prepare(`INSERT INTO knowledge_package_imports
    (package_digest,publisher,package_version,generated_at,scope,status,counts,imported_at)
    VALUES(?,?,?,?,?,?,?,?)`)
  oldInsert.run('digest-public', 'Pub', '1', '', 'public', 'imported', '{}', '2026-12-15T00:00:00.000Z')
  oldInsert.run('digest-a', 'Pub', '1', '', 'project-a', 'imported', '{}', '2026-12-15T00:01:00.000Z')
  oldInsert.run('digest-unknown', 'Pub', '1', '', 'project-ghost', 'imported', '{}', '2026-12-15T00:02:00.000Z')
  const batchInsert = db.prepare(`INSERT INTO knowledge_package_batches
    (batch_id,package_digest,project_key,visibility,scope,state,total,succeeded,failed,record,snapshot_path,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  batchInsert.run('old-public', 'digest-public', '__public__', 'global', 'public', 'completed', 1, 1, 0,
    JSON.stringify({ publisher: 'Pub', packageVersion: '1' }), '', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')
  batchInsert.run('old-a', 'digest-a', 'project-a', 'project', 'project-a', 'completed', 1, 1, 0,
    JSON.stringify({ publisher: 'Pub', packageVersion: '1' }), '', '2026-12-15T00:01:00.000Z', '2026-12-15T00:01:00.000Z')
  db.close()
  const audit = knowledgeSchemaAudit({ home })
  assert.equal(audit.legacyRows, 3)
  assert.equal(audit.reconstructed, 2)
  assert.equal(audit.unresolved, 1)
  assert.equal(audit.unresolvedRows, 1)
  assert.equal(listKnowledgePackageImports({ home, visibility: 'global' }).length, 1)
  assert.equal(listKnowledgePackageImports({ home, visibility: 'project', projectKey: 'project-a' }).length, 1)
  assert.equal(listKnowledgePackageImports({ home, visibility: 'global' }).some(row => row.packageDigest === 'digest-a'), false)
  knowledgeSchemaAudit({ home })
  const second = knowledgeSchemaAudit({ home })
  assert.equal(second.unresolvedRows, 1)
  assert.equal(listKnowledgePackageImports({ home, visibility: 'project', projectKey: 'project-a' }).length, 1)
  const raw = new DatabaseSync(path.join(home, 'index-v1.db'))
  assert.equal(Number(raw.prepare('SELECT COUNT(*) AS n FROM knowledge_package_imports').get().n), 3)
  raw.close()
})

await test('P10b migration failure rolls back schema and markers while preserving the old database', async () => {
  const home = caseHome('migration-atomic')
  fs.mkdirSync(home, { recursive: true })
  const oldDb = new DatabaseSync(path.join(home, 'index-v1.db'))
  oldDb.exec(`
    CREATE TABLE knowledge_index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE knowledge_package_imports (
      package_digest TEXT PRIMARY KEY, publisher TEXT NOT NULL DEFAULT '', package_version TEXT NOT NULL DEFAULT '',
      generated_at TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL DEFAULT 'public', status TEXT NOT NULL,
      counts TEXT NOT NULL DEFAULT '{}', imported_at TEXT NOT NULL
    );
    CREATE TABLE knowledge_package_batches (
      batch_id TEXT PRIMARY KEY, package_digest TEXT NOT NULL, project_key TEXT NOT NULL,
      visibility TEXT NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0,
      succeeded INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
      record TEXT NOT NULL DEFAULT '{}', snapshot_path TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `)
  oldDb.prepare(`INSERT INTO knowledge_package_imports
    (package_digest,publisher,package_version,generated_at,scope,status,counts,imported_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(
    'migration-fault-digest', 'Old Pub', '1', '', 'public', 'imported', '{}', '2026-12-15T00:00:00.000Z',
  )
  oldDb.prepare(`INSERT INTO knowledge_package_batches
    (batch_id,package_digest,project_key,visibility,scope,state,total,succeeded,failed,record,snapshot_path,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'migration-fault-batch', 'migration-fault-digest', '__public__', 'global', 'public', 'completed',
    1, 1, 0, JSON.stringify({ publisher: 'Old Pub', packageVersion: '1' }), '',
    '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z',
  )
  oldDb.close()

  assert.throws(
    () => knowledgeSchemaAudit({
      home,
      migrationFault(step) {
        if (step === 'before-commit') {
          throw Object.assign(new Error('injected migration failure'), { code: 'migration_fault' });
        }
      },
    }),
    error => error.code === 'migration_fault',
  )
  const afterFailure = new DatabaseSync(path.join(home, 'index-v1.db'))
  const unexpectedTables = afterFailure.prepare(`SELECT name FROM sqlite_master
    WHERE type='table' AND name IN (
      'knowledge_package_scope_imports','knowledge_document_events','knowledge_document_heads',
      'knowledge_operation_receipts','knowledge_batch_items','knowledge_package_legacy_unresolved'
    )`).all()
  assert.deepEqual(unexpectedTables, [])
  assert.equal(afterFailure.prepare('SELECT COUNT(*) AS n FROM knowledge_package_imports').get().n, 1)
  assert.equal(afterFailure.prepare('SELECT COUNT(*) AS n FROM knowledge_package_batches').get().n, 1)
  assert.equal(afterFailure.prepare(`SELECT COUNT(*) AS n FROM knowledge_index_meta
    WHERE key IN ('knowledge_scope_migration_v3','knowledge_store_schema_version')`).get().n, 0)
  afterFailure.close()

  const recovered = knowledgeSchemaAudit({ home })
  assert.equal(recovered.legacyRows, 1)
  assert.equal(recovered.reconstructed, 1)
  assert.equal(recovered.unresolved, 0)
  const reopened = new DatabaseSync(path.join(home, 'index-v1.db'))
  assert.equal(reopened.prepare(`SELECT value FROM knowledge_index_meta
    WHERE key='knowledge_store_schema_version'`).get().value, '2')
  assert.equal(reopened.prepare('SELECT COUNT(*) AS n FROM knowledge_package_imports').get().n, 1)
  reopened.close()
})

await test('P10c a database marked by a newer schema is rejected without rewriting it', async () => {
  const home = caseHome('migration-future')
  fs.mkdirSync(home, { recursive: true })
  const future = new DatabaseSync(path.join(home, 'index-v1.db'))
  future.exec(`
    CREATE TABLE knowledge_index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE future_only_data (value TEXT NOT NULL);
    INSERT INTO knowledge_index_meta(key,value) VALUES('knowledge_store_schema_version','999');
    INSERT INTO future_only_data(value) VALUES('keep-new-version-data');
  `)
  future.close()
  assert.throws(
    () => knowledgeSchemaAudit({ home }),
    error => error.code === 'knowledge_schema_too_new'
      && error.storedVersion === 999 && error.supportedVersion === 2,
  )
  const raw = new DatabaseSync(path.join(home, 'index-v1.db'))
  assert.equal(raw.prepare(`SELECT value FROM knowledge_index_meta
    WHERE key='knowledge_store_schema_version'`).get().value, '999')
  assert.equal(raw.prepare('SELECT value FROM future_only_data').get().value, 'keep-new-version-data')
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM sqlite_master
    WHERE type='table' AND name='knowledge_package_scope_imports'`).get().n, 0)
  raw.close()
})

await test('P11 concurrent rollback confirmations with the same operation produce one mutation and one replay', async () => {
  const home = caseHome('concurrent-rollback')
  const buffer = packageOf([{ sourceId: 'cr:1', title: 'Concurrent', body: 'concurrent body' }])
  const imported = previewAndImport(home, buffer)
  const preview = previewKnowledgePackageRollback(imported.result.batchId, { home })
  const stub = path.join(root, 'scripts', 'test-stub-register.mjs')
  const workerSource = `
    import { parentPort, workerData } from 'node:worker_threads';
    const { pathToFileURL } = await import('node:url');
    const gov = await import(pathToFileURL(workerData.packages).href);
    let result;
    try {
      result = gov.rollbackKnowledgePackageBatch(workerData.batchId, {
        home: workerData.home, previewId: workerData.previewId, requirePreview: true,
        operationId: workerData.operationId,
      });
    } catch (error) {
      result = { error: error.code || String(error.message || error) };
    }
    parentPort.postMessage(result);
  `
  const runWorker = () => new Promise((resolve, reject) => {
    const worker = new Worker(workerSource, {
      eval: true, execArgv: ['--import', pathToFileURL(stub).href],
      workerData: {
        home, batchId: imported.result.batchId, previewId: preview.previewId, operationId: 'rollback-same-op',
        packages: path.join(root, 'plugins', 'dsh-redteam-results', 'lib', 'knowledge-packages.js'),
      },
      env: { ...process.env, SAKER_TEST_HOME_PROCESS: String(process.pid) },
    })
    worker.once('message', resolve)
    worker.once('error', reject)
  })
  const results = await Promise.all([runWorker(), runWorker()])
  assert.equal(results.filter(row => !row.error).length, 2, JSON.stringify(results))
  assert.equal(results.filter(row => row.replayed === true).length, 1, JSON.stringify(results))
  assert.equal(results.filter(row => row.replayed === false).length, 1, JSON.stringify(results))
  assert.equal(results.filter(row => row.removed === 1).length, 2, JSON.stringify(results))
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows.length, 0)
})

await test('P11b two windows resuming one interrupted batch produce one completion without duplicates', async () => {
  const home = caseHome('two-window-resume')
  const buffer = packageOf([
    { sourceId: 'tw:1', title: 'Window one', body: 'window one body' },
    { sourceId: 'tw:2', title: 'Window two', body: 'window two body' },
  ])
  const initialPreview = previewKnowledgePackage(buffer, { home })
  let interrupted
  try {
    importKnowledgePackage(buffer, {
      home, expectedTargetKey: initialPreview.targetKey, expectedPackageDigest: initialPreview.packageDigest,
      expectedIndexRevision: initialPreview.indexRevision,
      beforeRowImport(row) { if (row.sourceId === 'tw:2') throw new Error('interrupt before second row') },
    })
  } catch (error) { interrupted = error }
  assert.equal(interrupted.code, 'package_import_incomplete')
  assert.equal(interrupted.batchId.length > 0, true)
  const resumePreview = previewKnowledgePackage(buffer, { home })
  const stub = path.join(root, 'scripts', 'test-stub-register.mjs')
  const workerSource = `
    import { parentPort, workerData } from 'node:worker_threads';
    const { pathToFileURL } = await import('node:url');
    const packages = await import(pathToFileURL(workerData.packages).href);
    try {
      const value = packages.importKnowledgePackage(Buffer.from(workerData.base64, 'base64'), {
        home: workerData.home, expectedTargetKey: workerData.expectedTargetKey,
        expectedPackageDigest: workerData.expectedPackageDigest,
        expectedIndexRevision: workerData.expectedIndexRevision,
      });
      parentPort.postMessage({ ok: true, batchId: value.batchId, imported: value.imported, outcome: value.outcome });
    } catch (error) {
      parentPort.postMessage({ ok: false, code: error.code || '', message: String(error.message || error) });
    }
  `
  const runWindow = () => new Promise((resolve, reject) => {
    const worker = new Worker(workerSource, {
      eval: true, execArgv: ['--import', pathToFileURL(stub).href],
      workerData: {
        home, base64: buffer.toString('base64'), expectedTargetKey: resumePreview.targetKey,
        expectedPackageDigest: resumePreview.packageDigest, expectedIndexRevision: resumePreview.indexRevision,
        packages: path.join(root, 'plugins', 'dsh-redteam-results', 'lib', 'knowledge-packages.js'),
      },
      env: { ...process.env, SAKER_TEST_HOME_PROCESS: String(process.pid) },
    })
    worker.once('message', resolve)
    worker.once('error', reject)
  })
  const results = await Promise.all([runWindow(), runWindow()])
  assert.equal(results.filter(item => item.ok).length, 1, JSON.stringify(results))
  assert.equal(results.filter(item => !item.ok).length, 1, JSON.stringify(results))
  const failedWindow = results.find(item => !item.ok)
  assert.equal(['index_changed', 'stale_preview'].includes(failedWindow.code), true, failedWindow.code)
  const completedWindow = results.find(item => item.ok)
  assert.equal(completedWindow.batchId, interrupted.batchId)
  assert.equal(completedWindow.imported, 1)
  const rows = listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
  assert.deepEqual(rows.map(row => row.sourceId).sort(), ['tw:1', 'tw:2'])
  const batch = getKnowledgePackageBatch(interrupted.batchId, { home })
  assert.equal(batch.state, 'completed')
  assert.equal(batch.succeeded, 2)
  assert.equal(batch.historicalWritten, 2)
  assert.equal(batch.packageConsistent, 2)
})

await test('P11c terminating a writer mid-transaction leaves no committed partial batch and retry is clean', async () => {
  const home = caseHome('crash-resume')
  const buffer = packageOf([
    { sourceId: 'crash:1', title: 'Crash one', body: 'crash one body' },
    { sourceId: 'crash:2', title: 'Crash two', body: 'crash two body' },
  ])
  const preview = previewKnowledgePackage(buffer, { home })
  const stub = path.join(root, 'scripts', 'test-stub-register.mjs')
  const signal = new SharedArrayBuffer(4)
  const workerSource = `
    import { parentPort, workerData } from 'node:worker_threads';
    const { pathToFileURL } = await import('node:url');
    const packages = await import(pathToFileURL(workerData.packages).href);
    try {
      packages.importKnowledgePackage(Buffer.from(workerData.base64, 'base64'), {
        home: workerData.home, expectedTargetKey: workerData.expectedTargetKey,
        expectedPackageDigest: workerData.expectedPackageDigest,
        expectedIndexRevision: workerData.expectedIndexRevision,
        beforeRowImport(row) {
          if (row.sourceId !== 'crash:2') return;
          parentPort.postMessage({ atSecondRow: true });
          Atomics.wait(new Int32Array(workerData.signal), 0, 0, 30000);
        },
      });
    } catch (error) {
      parentPort.postMessage({ error: String(error.message || error) });
    }
  `
  const worker = new Worker(workerSource, {
    eval: true, execArgv: ['--import', pathToFileURL(stub).href],
    workerData: {
      home, signal, base64: buffer.toString('base64'), expectedTargetKey: preview.targetKey,
      expectedPackageDigest: preview.packageDigest, expectedIndexRevision: preview.indexRevision,
      packages: path.join(root, 'plugins', 'dsh-redteam-results', 'lib', 'knowledge-packages.js'),
    },
    env: { ...process.env, SAKER_TEST_HOME_PROCESS: String(process.pid) },
  })
  await new Promise((resolve, reject) => {
    worker.once('message', message => {
      if (message.atSecondRow) resolve();
      else reject(new Error(message.error || JSON.stringify(message)));
    })
    worker.once('error', reject)
  })
  await worker.terminate()
  await sleep(30)
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows.length, 0)
  assert.equal(listKnowledgePackageBatchesPage('__public__', { home, visibility: 'global', limit: 20 }).rows.length, 0)
  const orphanedBatches = fs.existsSync(path.join(home, 'batches'))
    ? fs.readdirSync(path.join(home, 'batches')).filter(name => name.endsWith('.json')) : []
  const orphanedEntries = fs.existsSync(path.join(home, 'entries'))
    ? fs.readdirSync(path.join(home, 'entries')).filter(name => /^k-[a-f0-9]{32}-/.test(name)) : []
  assert.deepEqual(orphanedBatches, [])
  assert.deepEqual(orphanedEntries, [])
  const afterCrash = previewKnowledgePackage(buffer, { home })
  assert.equal(afterCrash.counts.new, 2)
  const retried = importKnowledgePackage(buffer, {
    home, expectedTargetKey: afterCrash.targetKey, expectedPackageDigest: afterCrash.packageDigest,
    expectedIndexRevision: afterCrash.indexRevision,
  })
  assert.equal(retried.imported, 2)
  assert.equal(retried.batchState, 'completed')
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows.length, 2)
})

await test('P12 editing away and back to the imported bytes still blocks rollback', async () => {
  const home = caseHome('edit-back')
  const body = 'imported bytes'
  const buffer = packageOf([{ sourceId: 'back:1', title: 'Back', body }])
  const imported = previewAndImport(home, buffer)
  indexKnowledgeEntry({
    projectKey: '__public__', visibility: 'global', sourceId: 'back:1', title: 'Back', text: 'other bytes',
  }, { home })
  indexKnowledgeEntry({
    projectKey: '__public__', visibility: 'global', sourceId: 'back:1', title: 'Back', text: body,
  }, { home })
  const preview = previewKnowledgePackageRollback(imported.result.batchId, { home })
  assert.equal(preview.recoverable, 0)
  assert.equal(preview.conflicts.length, 1)
  assert.equal(preview.conflicts[0].reason, 'user-edited')
  assert.equal(preview.outcome, 'blocked')
})

await test('P13 synthetic handbook keeps withdrawal, conflict, and project isolation distinct', async () => {
  const home = caseHome('handbook')
  const claims = [
    { sourceId: 'hb:a1', title: 'A1', body: 'A1 第2页 图书馆一楼 a1', product: 'Library', version: '1', applicability: 'applicable' },
    { sourceId: 'hb:a2', title: 'A2', body: 'A2 第11页 图书馆二楼 a2', product: 'Library', version: '2', applicability: 'applicable' },
    { sourceId: 'hb:b1', title: 'B1', body: 'B1 第5页 预约 b1', product: 'Library', version: '1', applicability: 'applicable', extra: { withdrawn: true } },
    { sourceId: 'hb:c1', title: 'C1 附件', body: 'C1 第8页 附件清单；第9页附件未提供。', product: 'Library', version: '1', applicability: 'applicable',
      extra: { attachmentStatus: 'missing', missingPages: [9] } },
  ]
  previewAndImport(home, packageOf(claims))
  const a2 = knowledgeDocumentSnapshot('__public__', 'hb:a2', { home, visibility: 'global' })
  assert.match(a2.text, /二楼/)
  const b1 = knowledgeDocumentSnapshot('__public__', 'hb:b1', { home, visibility: 'global' })
  assert.equal(b1.withdrawn, true)
  assert.equal(b1.applicability, 'not-applicable')
  const c1 = knowledgeDocumentSnapshot('__public__', 'hb:c1', { home, visibility: 'global' })
  assert.match(c1.text, /附件未提供/)
  assert.equal(c1.metadata.packageFields.item.attachmentStatus, 'missing')
  assert.deepEqual(c1.metadata.packageFields.item.missingPages, [9])
  assert.equal(searchKnowledgeIndex('__public__', { query: '二楼', visibility: 'global' }, { home }).rows.length, 1)
  const conflictPackage = packageOf([
    { sourceId: 'hb:d1', title: 'D1 时间', body: '第16页 开馆 09:00', identifier: 'HB-OPEN', product: 'Library', version: '3', conditions: 'Hall', applicability: 'applicable', sourceLabel: 'D1' },
    { sourceId: 'hb:d2', title: 'D2 时间', body: '第17页 开馆 10:00', identifier: 'HB-OPEN', product: 'Library', version: '3', conditions: 'Hall', applicability: 'not-applicable', sourceLabel: 'D2' },
  ])
  previewAndImport(home, conflictPackage)
  const rows = listKnowledgeEntries('__public__', { home, visibility: 'global', query: 'HB-OPEN' }).rows
  assert.deepEqual(rows.map(row => row.applicability).sort(), ['source-conflict', 'source-conflict'])

  const projectHome = caseHome('handbook-project')
  const projectPackage = packageOf([{ sourceId: 'hb:z1', title: 'Z1', body: '乙项目 图书馆 10:30 z1', product: 'Library', version: '1' }])
  const projectPreview = previewKnowledgePackage(projectPackage, { home: projectHome, scope: 'project', projectKey: 'project-A' })
  const projectResult = importKnowledgePackage(projectPackage, {
    home: projectHome, scope: 'project', projectKey: 'project-A',
    expectedTargetKey: projectPreview.targetKey, expectedPackageDigest: projectPreview.packageDigest,
    expectedIndexRevision: projectPreview.indexRevision,
  })
  assert.equal(projectResult.imported, 1)
  const otherPreview = previewKnowledgePackage(projectPackage, { home: projectHome, scope: 'project', projectKey: 'project-B' })
  assert.equal(otherPreview.counts.new, 1)
  assert.equal(searchKnowledgeIndex('project-B', { query: 'z1', visibility: 'project' }, { home: projectHome }).rows.length, 0)
  assert.equal(searchKnowledgeIndex('project-A', { query: 'z1', visibility: 'project' }, { home: projectHome }).rows.length, 1)
})

await test('P14 desktop knowledge UI exposes restore confirmation, rollback preview, outcomes and full batch history', async () => {
  const clientSource = fs.readFileSync(path.join(root, 'src', 'client', 'index.js'), 'utf8')
  for (const pattern of [
    /confirmRestoreDeleted:\s*restoreAck/,
    /knowledge\.package-rollback-preview/,
    /knowledge\.package-rollback/,
    /knowledge\.operation-status/,
    /knowledge\.package-batch-resolve/,
    /previewId:\s*attempt\.previewId/,
    /operationId:\s*attempt\.operationId/,
    /查看全部批次/,
    /仅回退可恢复项/,
    /保留个人状态并结束核对/,
    /历史写入/,
    /当前可见/,
    /与包一致/,
    /未观测到压缩事件/,
    /sakerKnowledgeCaptureScroll/,
    /sakerKnowledgeRestoreScroll/,
    /visibleBatches = batchLoadedKey === batchRequestKey/,
    /value: "completed_with_exceptions"/,
  ]) assert.match(clientSource, pattern)
  const knowledgePage = clientSource.slice(clientSource.indexOf('function SakerKnowledgePage(props)'),
    clientSource.indexOf('\nfunction SakerFindingsTable(', clientSource.indexOf('function SakerKnowledgePage(props)')))
  assert.doesNotMatch(knowledgePage, /function rollbackBatch\(/)
})

await test('P15 explicit resume-with-exceptions writes remaining rows without recreating deleted ones', async () => {
  const home = caseHome('resume-exceptions')
  const buffer = packageOf([
    { sourceId: 're:1', title: 'One', body: 'one' },
    { sourceId: 're:2', title: 'Two', body: 'two' },
  ])
  const preview = previewKnowledgePackage(buffer, { home })
  let failure
  try {
    importKnowledgePackage(buffer, {
      home, expectedTargetKey: preview.targetKey, expectedPackageDigest: preview.packageDigest,
      expectedIndexRevision: preview.indexRevision,
      beforeRowImport(row) { if (row.sourceId === 're:2') throw new Error('stop second') },
    })
  } catch (error) { failure = error }
  deleteKnowledgeEntry('__public__', 're:1', { home, visibility: 'global' })
  const retryPreview = previewKnowledgePackage(buffer, { home })
  const resumed = importKnowledgePackage(buffer, {
    home, expectedTargetKey: retryPreview.targetKey, expectedPackageDigest: retryPreview.packageDigest,
    expectedIndexRevision: retryPreview.indexRevision, allowResumeWithExceptions: true,
  })
  assert.equal(resumed.imported, 1)
  assert.equal(resumed.batchState, 'completed_with_exceptions')
  const rows = listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
  assert.equal(rows.some(row => row.sourceId === 're:1'), false)
  assert.equal(rows.some(row => row.sourceId === 're:2'), true)
  const batch = getKnowledgePackageBatch(failure.batchId, { home })
  assert.equal(batch.historicalWritten, 2)
  assert.equal(batch.currentVisible, 1)
  assert.equal(batch.packageConsistent, 1)
  assert.equal(batch.keptExceptions.length, 1)
  assert.equal(batch.needsReview, 0)
})

await test('P16 removing a core paragraph is an update even when source ID and row count stay the same', async () => {
  const home = caseHome('paragraph')
  const first = packageOf([{ sourceId: 'para:1', title: 'Paragraph', body: 'paragraph one\n\nparagraph two' }])
  previewAndImport(home, first)
  const shorter = packageOf([{ sourceId: 'para:1', title: 'Paragraph', body: 'paragraph one' }])
  const preview = previewKnowledgePackage(shorter, { home })
  assert.equal(preview.rows.length, 1)
  assert.equal(preview.counts.update, 1)
  assert.equal(preview.rows[0].action, 'update')
  assert.match(preview.rows[0].changedFields.join(' '), /content/)
})

await test('P17 global listing can exclude bundle data for the public-import source', async () => {
  const home = caseHome('source-kind-filter')
  for (let index = 0; index < 3; index += 1) {
    indexKnowledgeEntry({
      projectKey: '__public__', visibility: 'global', sourceId: 'filter-bundle-' + index,
      sourceKind: 'bundle', title: 'Bundle ' + index, text: 'bundle body ' + index,
    }, { home })
    indexKnowledgeEntry({
      projectKey: '__public__', visibility: 'global', sourceId: 'filter-public-' + index,
      sourceKind: 'manual', title: 'Public ' + index, text: 'public body ' + index,
    }, { home })
  }
  indexKnowledgeEntry({
    projectKey: 'project-private', visibility: 'project', sourceId: 'filter-private',
    sourceKind: 'manual', title: 'Private project', text: 'private body',
  }, { home })
  const allGlobal = listKnowledgeEntries('__public__', { home, visibility: 'global', limit: 100 })
  assert.equal(allGlobal.total, 6)
  const publicOnly = listKnowledgeEntries('__public__', {
    home, visibility: 'global', excludeSourceKind: 'bundle', limit: 2, offset: 0,
  })
  assert.equal(publicOnly.total, 3)
  assert.equal(publicOnly.rows.length, 2)
  assert(publicOnly.rows.every(row => row.sourceKind === 'manual'))
  assert.equal(publicOnly.nextOffset, 2)
  const page2 = listKnowledgeEntries('__public__', {
    home, visibility: 'global', excludeSourceKind: 'bundle', limit: 2, offset: 2,
  })
  assert.equal(page2.rows.length, 1)
  assert.equal(page2.nextOffset, null)
})

if (process.exitCode) console.error('knowledge V2 final checks failed')
else console.log(`${checks} knowledge V2 final checks passed`)
