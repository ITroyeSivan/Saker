import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  importKnowledgePackage, knowledgePackageImports, previewKnowledgePackage,
  rollbackKnowledgePackageBatch,
} from '../plugins/dsh-redteam-results/lib/knowledge-packages.js'
import {
  deleteKnowledgeEntry, indexKnowledgeEntry, knowledgeHome, listKnowledgeEntries, knowledgeIndexStatus,
  knowledgeDocumentSnapshot, knowledgeReadiness, listKnowledgePackageBatches, readKnowledgeIndexRef, searchKnowledgeIndex,
} from '../plugins/dsh-redteam-results/lib/knowledge-index.js'
import { listLegacyKnowledge, readLegacyKnowledgeRef } from '../plugins/dsh-redteam-results/lib/legacy-knowledge.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-kpkg-'))
const sha = value => createHash('sha256').update(value).digest('hex')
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
    local.writeUInt16LE(0, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuffer.length, 26); local.writeUInt16LE(0, 28)
    locals.push(local, nameBuffer, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8); central.writeUInt16LE(0, 10); central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuffer.length, 28)
    central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32); central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36); central.writeUInt32LE(0, 38); central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuffer)
    offset += local.length + nameBuffer.length + data.length
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}
function packageBuffer(version, body, extra = {}) {
  const contentPath = 'announcements/acme-2026-001.md'
  const item = {
    path: contentPath, sha256: sha(Buffer.from(body)), sourceId: 'acme:SA-2026-001',
    identifier: 'CVE-2026-12345', sourceLabel: 'ACME PSIRT', title: 'ACME 组件解析公告',
    product: 'Acme Gateway', version: '<= 4.2', affectedScope: 'Acme Gateway 4.0-4.2',
    fixedVersion: '4.2.1', conditions: '启用 XML 导入', publishedAt: '2026-12-01T00:00:00Z',
    sourceUrl: 'https://acme.example/advisories/SA-2026-001', license: 'Internal review',
    ...extra,
  }
  return zip([
    ['manifest.json', JSON.stringify({ formatVersion: 1, publisher: 'ACME PSIRT', packageVersion: version,
      generatedAt: '2026-12-04T00:00:00Z', license: 'Internal review', contents: [item] })],
    [contentPath, body],
  ])
}

let checks = 0
const ok = label => { checks += 1; console.log('ok ' + label) }
try {
  const firstBody = '# ACME-2026-001\n\n组件解析受输入影响。\n\nCVE-2026-12345 已确认。\n'
  const first = previewKnowledgePackage(packageBuffer('2026.12.1', firstBody), { home })
  assert.equal(first.counts.new, 1)
  assert.equal(first.counts.rejected, 0)
  ok('preview validates manifest and digest')

  const imported = importKnowledgePackage(packageBuffer('2026.12.1', firstBody), {
    home, expectedTargetKey: first.targetKey, expectedPackageDigest: first.packageDigest,
    expectedIndexRevision: first.indexRevision,
  })
  assert.equal(imported.imported, 1)
  assert.equal(knowledgeReadiness({ home }).status, 'available')
  assert.ok(knowledgeReadiness({ home }).documents >= 1)
  const publicList = listKnowledgeEntries('__public__', { home, visibility: 'global' })
  assert.equal(publicList.rows.length, 1)
  assert.equal(publicList.rows[0].announcement.identifier, 'CVE-2026-12345')
  assert.equal(publicList.rows[0].applicability, 'unknown')
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global', query: 'CVE-2026-12345' }).rows.length, 1)
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global', query: 'acme gateway' }).rows.length, 1)
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global', query: '4.0-4.2' }).rows.length, 1)
  ok('public package imports into all-project offline index')

  const hit = searchKnowledgeIndex('project-a', { query: 'CVE-2026-12345', visibility: 'global' }, { home }).rows[0]
  assert(hit)
  const before = readKnowledgeIndexRef(hit.ref, {}, { projectKey: 'project-a', home })
  assert.match(before.text, /组件解析受输入影响/)
  ok('public announcement is retrievable from an unrelated project')

  const repeatedPreview = previewKnowledgePackage(packageBuffer('2026.12.1', firstBody), { home })
  const repeated = importKnowledgePackage(packageBuffer('2026.12.1', firstBody), {
    home, expectedTargetKey: repeatedPreview.targetKey, expectedPackageDigest: repeatedPreview.packageDigest,
    expectedIndexRevision: repeatedPreview.indexRevision,
  })
  assert.equal(repeated.counts.same, 1)
  assert.equal(repeated.imported, 0)
  assert.equal(knowledgeIndexStatus('__public__', { home }).documents, 1)
  const publicStatus = knowledgeIndexStatus('project-a', { home })
  assert.equal(publicStatus.publicCount, 1)
  assert.equal(publicStatus.projectCount, 0)
  assert.equal(publicStatus.bundleCount, 0)
  ok('repeated package is idempotent')

  const extensionBody = 'EXTENSION_FIELDS_MUST_PERSIST\n'
  const extensionPackage = reverseOrder => {
    const manifest = reverseOrder
      ? { contents: [{
        title: 'Extended manifest item', sourceId: 'ext:notes', sourceLabel: 'Extension Fixture',
        path: 'ext/notes.md', sha256: sha(Buffer.from(extensionBody)), nestedItem: [{ b: 2, a: 1 }],
      }], formatVersion: 1, publisher: 'Extension Fixture', packageVersion: '1',
        department: 'fiction', notes: 'handbook extension', emptyMarker: null }
      : { formatVersion: 1, publisher: 'Extension Fixture', packageVersion: '1',
        notes: 'handbook extension', department: 'fiction', emptyMarker: null,
        contents: [{
          sourceId: 'ext:notes', sourceLabel: 'Extension Fixture', title: 'Extended manifest item',
          path: 'ext/notes.md', sha256: sha(Buffer.from(extensionBody)), nestedItem: [{ a: 1, b: 2 }],
        }] }
    return zip([['manifest.json', JSON.stringify(manifest)], ['ext/notes.md', extensionBody]])
  }
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const buffer = extensionPackage(attempt === 2)
    const preview = previewKnowledgePackage(buffer, { home })
    assert.equal(preview.rows[0].action, attempt === 1 ? 'new' : 'same')
    const importedExtension = importKnowledgePackage(buffer, {
      home, expectedTargetKey: preview.targetKey, expectedPackageDigest: preview.packageDigest,
      expectedIndexRevision: preview.indexRevision,
    })
    assert.equal(importedExtension.imported, attempt === 1 ? 1 : 0)
    assert.equal(importedExtension.batchId === '', attempt !== 1)
  }
  const extensionSnapshot = knowledgeDocumentSnapshot('__public__', 'ext:notes', { home, visibility: 'global' })
  assert.equal(extensionSnapshot.revision, 1)
  assert.deepEqual(extensionSnapshot.metadata.packageFields.manifest, {
    department: 'fiction', emptyMarker: null, notes: 'handbook extension',
  })
  assert.deepEqual(extensionSnapshot.metadata.packageFields.item.nestedItem, [{ a: 1, b: 2 }])
  ok('top-level and nested extension fields persist and repeated confirmation is idempotent')

  const metadataOnly = previewKnowledgePackage(packageBuffer('2026.12.1-meta', firstBody, { fixedVersion: '4.2.2' }), { home })
  assert.equal(metadataOnly.counts.update, 1)
  assert.equal(metadataOnly.counts.same, 0)
  const importedMetadata = importKnowledgePackage(packageBuffer('2026.12.1-meta', firstBody, { fixedVersion: '4.2.2' }), { home })
  assert.equal(importedMetadata.counts.update, 1)
  ok('metadata-only change is an update even when body bytes are identical')

  const revisedBody = firstBody + '\n更新：仅在启用兼容模式时受影响。\n'
  const revised = importKnowledgePackage(packageBuffer('2026.12.2', revisedBody, { conditions: '启用兼容模式' }), { home })
  assert.equal(revised.counts.update, 1)
  const oldStill = readKnowledgeIndexRef(hit.ref, {}, { projectKey: 'project-a', home })
  assert.match(oldStill.text, /组件解析受输入影响/)
  assert.equal(oldStill.historical, true)
  assert.equal(oldStill.sourceId, 'acme:SA-2026-001')
  ok('old reference still reads the exact previous revision')

  const project = importKnowledgePackage(packageBuffer('2026.12.1', firstBody), {
    home, scope: 'project', projectKey: 'project-a',
  })
  assert.equal(project.counts.new, 1)
  assert.equal(searchKnowledgeIndex('project-b', { query: 'ACME-2026-001', visibility: 'project' }, { home }).rows.length, 0)
  assert.equal(searchKnowledgeIndex('project-a', { query: 'ACME-2026-001', visibility: 'project' }, { home }).rows.length > 0, true)
  const projectStatus = knowledgeIndexStatus('project-a', { home })
  assert.equal(projectStatus.projectCount, 1)
  assert.equal(knowledgeIndexStatus('project-b', { home }).projectCount, 0)
  ok('project package stays inside its project')

  const targetPreview = previewKnowledgePackage(packageBuffer('2026.12.2b', '# TARGET\n\nCVE-2026-77777 范围校验。\n', {
    sourceId: 'target:SA-1', title: '范围校验公告',
  }), { home, scope: 'project', projectKey: 'project-a' })
  const bBefore = listKnowledgeEntries('project-b', { home, visibility: 'project' }).rows.length
  assert.throws(() => importKnowledgePackage(packageBuffer('2026.12.2b', '# TARGET\n\nCVE-2026-77777 范围校验。\n', {
    sourceId: 'target:SA-1', title: '范围校验公告',
  }), {
    home, scope: 'project', projectKey: 'project-b',
    expectedTargetKey: targetPreview.targetKey,
    expectedPackageDigest: targetPreview.packageDigest,
    expectedIndexRevision: targetPreview.indexRevision,
  }), /其他范围|重新预览/)
  assert.equal(listKnowledgeEntries('project-b', { home, visibility: 'project' }).rows.length, bBefore)
  ok('an A-project preview cannot import the same package into B')
  assert.throws(() => importKnowledgePackage(packageBuffer('2026.12.2c', '# TARGET\n\nCVE-2026-77778 缺少目标键。\n', {
    sourceId: 'target:SA-2', title: '缺少目标键公告',
  }), {
    home, scope: 'project', projectKey: 'project-a', confirmPreview: true,
    expectedPackageDigest: targetPreview.packageDigest,
    expectedIndexRevision: targetPreview.indexRevision,
  }), /缺少目标范围|重新预览/)
  ok('a legacy confirmation without target identity requires a fresh preview')

  const badPath = zip([
    ['manifest.json', JSON.stringify({ formatVersion: 1, publisher: 'x', packageVersion: '1', contents: [
      { path: '../escape.md', sha256: sha(Buffer.from('x')), sourceId: 'x:1', title: 'x' },
    ] })],
  ])
  const rejected = previewKnowledgePackage(badPath, { home })
  assert.equal(rejected.counts.rejected, 1)
  assert.throws(() => importKnowledgePackage(badPath, { home }), /拒绝项/)
  assert.equal(exists('/escape.md'), false)
  ok('unsafe package is rejected before writing')

  function volumePackage(count) {
    const files = [], contents = []
    for (let index = 0; index < count; index += 1) {
      const body = `K06 volume entry ${index}\n`
      const relative = `k06/${index}.md`
      files.push([relative, body])
      contents.push({ path: relative, sha256: sha(Buffer.from(body)), sourceId: `k06:${index}`, title: `K06 ${index}` })
    }
    files.unshift(['manifest.json', JSON.stringify({ formatVersion: 1, publisher: 'K06', packageVersion: '1', contents })])
    return zip(files)
  }
  const fiveHundred = previewKnowledgePackage(volumePackage(500), { home })
  assert.equal(fiveHundred.counts.new, 500)
  assert.equal(fiveHundred.counts.rejected, 0)
  assert.throws(() => previewKnowledgePackage(volumePackage(501), { home }), /500/)
  const missingBody = previewKnowledgePackage(zip([
    ['manifest.json', JSON.stringify({ formatVersion: 1, publisher: 'K06', packageVersion: '1', contents: [
      { path: 'k06/missing.md', sha256: sha(Buffer.from('x')), sourceId: 'k06:missing', title: 'Missing body' },
    ] })],
  ]), { home })
  assert.equal(missingBody.counts.rejected, 1)
  assert.match(missingBody.rows[0].reasons.join(' '), /找不到该路径/)
  const mismatched = previewKnowledgePackage(zip([
    ['manifest.json', JSON.stringify({ formatVersion: 1, publisher: 'K06', packageVersion: '1', contents: [
      { path: 'k06/bad.md', sha256: sha(Buffer.from('expected')), sourceId: 'k06:bad', title: 'Digest mismatch' },
    ] })],
    ['k06/bad.md', 'actual'],
  ]), { home })
  assert.equal(mismatched.counts.rejected, 1)
  assert.match(mismatched.rows[0].reasons.join(' '), /SHA256 与正文不一致/)
  const duplicateSource = previewKnowledgePackage(zip([
    ['manifest.json', JSON.stringify({ formatVersion: 1, publisher: 'K06', packageVersion: '1', contents: [
      { path: 'k06/one.md', sha256: sha(Buffer.from('one')), sourceId: 'k06:dup', title: 'First' },
      { path: 'k06/two.md', sha256: sha(Buffer.from('two')), sourceId: 'k06:dup', title: 'Second' },
    ] })],
    ['k06/one.md', 'one'],
    ['k06/two.md', 'two'],
  ]), { home })
  assert.equal(duplicateSource.counts.new, 0)
  assert.equal(duplicateSource.counts.rejected, 2)
  assert.match(duplicateSource.rows[0].reasons.join(' '), /duplicate_source/)
  assert.match(duplicateSource.rows[1].reasons.join(' '), /duplicate_source/)
  ok('500 entries pass, 501 require volumes, and missing/digest/duplicate errors are explicit')

  const conflictBase = packageBuffer('2026.12.3', '# CONFLICT A\n\nCVE-2026-54321 适用。\n', {
    sourceId: 'conflict:a', identifier: 'CVE-2026-54321', sourceLabel: 'Source A', title: '同条件公告 A',
    product: 'Conflict Gateway', version: '1.0', conditions: '相同条件', applicability: 'applicable',
  })
  assert.equal(importKnowledgePackage(conflictBase, { home }).counts.new, 1)
  const secondSource = packageBuffer('2026.12.3', '# CONFLICT B\n\nCVE-2026-54321 不适用。\n', {
    sourceId: 'conflict:b', identifier: 'CVE-2026-54321', sourceLabel: 'Source B', title: '同条件公告 B',
    product: 'Conflict Gateway', version: '1.0', conditions: '相同条件', applicability: 'not-applicable',
  })
  const conflict = importKnowledgePackage(secondSource, { home })
  assert.equal(conflict.counts.new, 1)
  assert.equal(conflict.rows[0].applicability, 'source-conflict')
  const conflictingRows = listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
    .filter(row => row.identifier === 'CVE-2026-54321')
  assert.deepEqual(conflictingRows.map(row => row.applicability).sort(), ['source-conflict', 'source-conflict'])
  ok('opposite conclusions on the same conditions are marked source-conflict on both sources')

  const withdrawn = packageBuffer('2026.12.4', revisedBody, { withdrawn: true })
  const withdrawal = importKnowledgePackage(withdrawn, { home })
  assert.equal(withdrawal.rows[0].withdrawn, true)
  const withdrawnList = listKnowledgeEntries('__public__', { home, visibility: 'global' })
  assert.equal(withdrawnList.rows.find(row => row.sourceId === 'acme:SA-2026-001').withdrawn, true)
  const withdrawnSearch = searchKnowledgeIndex('__public__', { query: 'acme', visibility: 'global' }, { home })
  assert(withdrawnSearch.rows.some(row => row.withdrawn === true && row.applicability === 'not-applicable'))
  ok('withdrawal keeps the record and marks the version withdrawn')

  for (let index = 0; index < 100; index += 1) {
    const sourceId = 'bulk:' + String(index).padStart(3, '0')
    indexKnowledgeEntry({
      projectKey: '__public__', visibility: 'global', sourceId,
      title: 'Bulk ' + index, text: 'Bulk body ' + index, sourceLabel: 'Bulk',
      metadata: {
        license: 'Internal review',
        announcement: { identifier: sourceId, source: 'Bulk', sourceUrl: '', publishedAt: '', affectedScope: '', fixedVersion: '', conditions: '', withdrawn: false, sourceConflict: false, knownExploited: false, license: 'Internal review' },
      },
    }, { home })
  }
  const publicDb = path.join(knowledgeHome({ home }), 'index-v1.db')
  const db = new DatabaseSync(publicDb)
  db.prepare("UPDATE knowledge_documents SET updated_at='2000-01-01T00:00:00.000Z' WHERE source_id='bulk:000'").run()
  db.close()
  const bulkBody = 'Bulk body 0'
  const bulkPackage = zip([
    ['manifest.json', JSON.stringify({ formatVersion: 1, publisher: 'Bulk', packageVersion: '1', license: 'Internal review',
      contents: [{ path: 'bulk/0.md', sha256: sha(Buffer.from(bulkBody)), sourceId: 'bulk:000', title: 'Bulk 0', sourceLabel: 'Bulk' }] })],
    ['bulk/0.md', bulkBody],
  ])
  const bulkPreview = previewKnowledgePackage(bulkPackage, { home })
  assert.equal(bulkPreview.counts.new, 0, 'the 101st existing row must be compared, not treated as new')
  assert.equal(bulkPreview.rows[0].action === 'same' || bulkPreview.rows[0].action === 'update', true,
    'the 101st existing row is compared against the persisted business fields')
  ok('preview finds duplicate beyond the first 100 current rows')

  assert.equal(knowledgePackageImports({ home }).length > 0, true)
  ok('package import history is recorded')

  // K08: a mid-volume failure keeps batch state, retry is idempotent, rollback restores prior text
  // and preserves a user edit made after the partial import.
  const k08Entries = [
    { id: 'k08:existing', title: 'K08 Existing', body: 'K08_NEW_EXISTING' },
    { id: 'k08:new1', title: 'K08 New One', body: 'K08_NEW_ONE' },
    { id: 'k08:new2', title: 'K08 New Two', body: 'K08_NEW_TWO' },
  ]
  const k08Files = k08Entries.map((item, index) => [`k08/${index}.md`, item.body])
  const k08Manifest = {
    formatVersion: 1, publisher: 'K08 Fixture', packageVersion: 'k08-1', license: 'Internal test fixture',
    contents: k08Entries.map((item, index) => ({
      path: `k08/${index}.md`, sha256: sha(Buffer.from(item.body)),
      sourceId: item.id, title: item.title, sourceLabel: 'K08 Fixture',
    })),
  }
  const k08Package = zip([['manifest.json', JSON.stringify(k08Manifest)], ...k08Files])
  indexKnowledgeEntry({
    projectKey: '__public__', visibility: 'global', sourceId: 'k08:existing',
    title: 'K08 Existing', text: 'K08_OLD_EXISTING', sourceKind: 'local', sourceLabel: 'K08 Fixture',
  }, { home })
  let k08Failure
  try {
    importKnowledgePackage(k08Package, {
      home,
      beforeRowImport(row) {
        if (row.sourceId === 'k08:new2') throw new Error('simulated mid-volume write failure')
      },
    })
  } catch (error) {
    k08Failure = error
  }
  assert.equal(k08Failure?.code, 'package_import_incomplete')
  assert.equal(k08Failure.succeeded, 2)
  assert.equal(k08Failure.failed, 1)
  const k08BatchId = k08Failure.batchId
  assert(k08BatchId)
  const incompleteBatch = listKnowledgePackageBatches('__public__', { home, visibility: 'global' })
    .find(item => item.batchId === k08BatchId)
  assert.equal(incompleteBatch.state, 'incomplete')
  assert.equal(incompleteBatch.succeeded, 2)
  assert.equal(incompleteBatch.failed, 1)
  assert.equal(incompleteBatch.failedItems[0].sourceId, 'k08:new2')
  const k08Partial = listKnowledgeEntries('__public__', { home, visibility: 'global', query: 'K08' }).rows
  assert(k08Partial.some(row => row.sourceId === 'k08:existing'))
  assert(k08Partial.some(row => row.sourceId === 'k08:new1'))
  assert(!k08Partial.some(row => row.sourceId === 'k08:new2'))

  indexKnowledgeEntry({
    projectKey: '__public__', visibility: 'global', sourceId: 'k08:new1',
    title: 'K08 New One', text: 'K08_USER_EDIT', sourceKind: 'local', sourceLabel: 'K08 Fixture',
  }, { home })
  const k08Retry = importKnowledgePackage(k08Package, { home })
  assert.equal(k08Retry.batchId, k08BatchId, 'retry resumes the same batch')
  assert.equal(k08Retry.batchState, 'needs_review', 'a manual edit after the interruption pauses the resume')
  assert.equal(k08Retry.imported, 0, 'no row is written before the changed item is reconciled')
  assert.equal(k08Retry.needsReview[0].sourceId, 'k08:new1')
  assert.equal(k08Retry.needsReview[0].reason, 'user-edited')
  const k08AfterRetry = listKnowledgeEntries('__public__', { home, visibility: 'global', query: 'K08' }).rows
  assert.equal(k08AfterRetry.filter(row => row.sourceId === 'k08:new2').length, 0)
  assert.equal(k08AfterRetry.find(row => row.sourceId === 'k08:new1').title, 'K08 New One')
  const userEditHit = searchKnowledgeIndex('__public__', { query: 'K08_USER_EDIT', visibility: 'global' }, { home }).rows[0]
  assert(userEditHit)
  assert.match(readKnowledgeIndexRef(userEditHit.ref, {}, { projectKey: '__public__', home }).text, /K08_USER_EDIT/)

  const k08Blocked = rollbackKnowledgePackageBatch(k08BatchId, { home })
  assert.equal(k08Blocked.outcome, 'blocked')
  assert.equal(k08Blocked.restored, 0)
  const k08Rollback = rollbackKnowledgePackageBatch(k08BatchId, { home, allowPartial: true })
  assert.equal(k08Rollback.state, 'rollback_conflict')
  assert.equal(k08Rollback.outcome, 'partial')
  assert.equal(k08Rollback.restored, 1)
  assert.equal(k08Rollback.removed, 0)
  assert.equal(k08Rollback.conflicts.length, 1)
  assert.equal(k08Rollback.conflicts[0].sourceId, 'k08:new1')
  const k08AfterRollback = listKnowledgeEntries('__public__', { home, visibility: 'global', query: 'K08' }).rows
  assert(k08AfterRollback.some(row => row.sourceId === 'k08:existing'))
  assert(k08AfterRollback.some(row => row.sourceId === 'k08:new1'))
  assert(!k08AfterRollback.some(row => row.sourceId === 'k08:new2'))
  const oldHit = searchKnowledgeIndex('__public__', { query: 'K08_OLD_EXISTING', visibility: 'global' }, { home }).rows[0]
  assert(oldHit)
  assert.match(readKnowledgeIndexRef(oldHit.ref, {}, { projectKey: '__public__', home }).text, /K08_OLD_EXISTING/)
  const editedAfterRollback = searchKnowledgeIndex('__public__', { query: 'K08_USER_EDIT', visibility: 'global' }, { home }).rows[0]
  assert(editedAfterRollback)
  assert.match(readKnowledgeIndexRef(editedAfterRollback.ref, {}, { projectKey: '__public__', home }).text, /K08_USER_EDIT/)

  const cleanBody = 'K08_CLEAN_ROLLBACK'
  const cleanPackage = zip([
    ['manifest.json', JSON.stringify({ formatVersion: 1, publisher: 'K08 Fixture', packageVersion: 'k08-clean', contents: [
      { path: 'k08/clean.md', sha256: sha(Buffer.from(cleanBody)), sourceId: 'k08:clean', title: 'K08 Clean', sourceLabel: 'K08 Fixture' },
    ] })],
    ['k08/clean.md', cleanBody],
  ])
  const cleanImport = importKnowledgePackage(cleanPackage, { home })
  const cleanRollback = rollbackKnowledgePackageBatch(cleanImport.batchId, { home })
  assert.equal(cleanRollback.state, 'rolled_back')
  assert.equal(cleanRollback.removed, 1)
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
    .some(row => row.sourceId === 'k08:clean'), false)
  ok('partial import records batch, retries without duplicates, and rollback preserves user edits')

  const repeatBody = 'K08_REPEAT_ROLLBACK'
  const repeatPackage = zip([
    ['manifest.json', JSON.stringify({ formatVersion: 1, publisher: 'K08 Fixture', packageVersion: 'k08-repeat', contents: [
      { path: 'k08/repeat.md', sha256: sha(Buffer.from(repeatBody)), sourceId: 'k08:repeat', title: 'K08 Repeat', sourceLabel: 'K08 Fixture' },
    ] })],
    ['k08/repeat.md', repeatBody],
  ])
  const repeatFirst = importKnowledgePackage(repeatPackage, { home })
  assert.equal(rollbackKnowledgePackageBatch(repeatFirst.batchId, { home }).removed, 1)
  const repeatSecond = importKnowledgePackage(repeatPackage, { home })
  assert.equal(repeatSecond.imported, 1)
  const repeatRollback = rollbackKnowledgePackageBatch(repeatSecond.batchId, { home })
  assert.equal(repeatRollback.state, 'rolled_back')
  assert.equal(repeatRollback.removed, 1)
  assert.equal(repeatRollback.restored, 0)
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
    .some(row => row.sourceId === 'k08:repeat'), false)
  ok('rollback after re-import removes the active package instead of restoring a hidden revision')

  const deletedBody = 'K08_USER_DELETE'
  const deletedPackage = zip([
    ['manifest.json', JSON.stringify({ formatVersion: 1, publisher: 'K08 Fixture', packageVersion: 'k08-delete', contents: [
      { path: 'k08/delete.md', sha256: sha(Buffer.from(deletedBody)), sourceId: 'k08:delete', title: 'K08 Delete', sourceLabel: 'K08 Fixture' },
    ] })],
    ['k08/delete.md', deletedBody],
  ])
  indexKnowledgeEntry({
    projectKey: '__public__', visibility: 'global', sourceId: 'k08:delete',
    title: 'K08 Delete Prior', text: 'K08_OLD_DELETE', sourceKind: 'local', sourceLabel: 'K08 Fixture',
  }, { home })
  const deletedImport = importKnowledgePackage(deletedPackage, { home })
  deleteKnowledgeEntry('__public__', 'k08:delete', { home, visibility: 'global' })
  const deletedRollback = rollbackKnowledgePackageBatch(deletedImport.batchId, { home })
  assert.equal(deletedRollback.state, 'rollback_conflict')
  assert.equal(deletedRollback.conflicts[0].reason, 'user-deleted')
  assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
    .some(row => row.sourceId === 'k08:delete'), false)
  ok('rollback preserves a deletion made after import')

  const metadataBody = 'K08_METADATA_ROLLBACK'
  const metadataPackage = fixed => zip([
    ['manifest.json', JSON.stringify({ formatVersion: 1, publisher: 'K08 Fixture', packageVersion: 'k08-meta-' + fixed, contents: [
      { path: 'k08/meta.md', sha256: sha(Buffer.from(metadataBody)), sourceId: 'k08:meta',
        title: 'K08 Meta', sourceLabel: 'K08 Fixture', fixedVersion: fixed },
    ] })],
    ['k08/meta.md', metadataBody],
  ])
  const metadataImport = importKnowledgePackage(metadataPackage('1.0'), { home })
  assert.equal(importKnowledgePackage(metadataPackage('1.1'), { home }).counts.update, 1)
  const metadataRollback = rollbackKnowledgePackageBatch(metadataImport.batchId, { home })
  assert.equal(metadataRollback.state, 'rollback_conflict')
  assert.equal(metadataRollback.conflicts[0].reason, 'later_batch')
  const metadataCurrent = listKnowledgeEntries('__public__', { home, visibility: 'global', query: 'K08 Meta' }).rows[0]
  assert.equal(metadataCurrent.announcement.fixedVersion, '1.1')
  ok('rollback preserves a metadata-only update made after import')

  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-legacy-browse-'))
  try {
    const legacyPath = path.join(legacyDir, 'knowledge.sqlite')
    const legacyDb = new DatabaseSync(legacyPath)
    legacyDb.exec(`CREATE TABLE knowledge_docs(source_id TEXT,path TEXT,mtime_ms REAL,size INTEGER,sha1 TEXT,
      chunk_count INTEGER,indexed_at TEXT,doc_date TEXT,version_conditions TEXT,product_aliases TEXT);
      CREATE TABLE knowledge_chunks(source_id TEXT,kind TEXT,scope TEXT,pack_id TEXT,license TEXT,priority INTEGER,
      path TEXT,path_search TEXT,title TEXT,title_search TEXT,heading TEXT,heading_search TEXT,body TEXT,
      body_search TEXT,start_line INTEGER,end_line INTEGER);`)
    legacyDb.prepare('INSERT INTO knowledge_docs VALUES(?,?,?,?,?,?,?,?,?,?)').run(
      'legacy-source', 'ctf/web.md', Date.now(), 24, 'sha-legacy', 1,
      '2026-01-02T00:00:00.000Z', '2026-01-01', '', '')
    legacyDb.prepare('INSERT INTO knowledge_chunks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'legacy-source', 'ctf', 'global', '', 'CC-BY-4.0', 1, 'ctf/web.md', 'ctf web',
      'Web 题目录', 'web', '入口', 'entry', '先确认入口和响应差异。', 'entry response', 1, 1)
    legacyDb.close()
    const legacyList = listLegacyKnowledge({ query: 'Web', offset: 0, limit: 20 }, { legacyDbPath: legacyPath })
    assert.equal(legacyList.available, true)
    assert.equal(legacyList.total, 1)
    assert.equal(legacyList.rows[0].title, 'Web 题目录')
    const legacyMiss = listLegacyKnowledge({ query: '不存在-xyz', offset: 0, limit: 20 }, { legacyDbPath: legacyPath })
    assert.equal(legacyMiss.total, 0)
    assert.equal(legacyMiss.rows.length, 0)
    const legacyRead = readLegacyKnowledgeRef(legacyList.rows[0].ref, {}, { legacyDbPath: legacyPath })
    assert.match(legacyRead.text, /先确认入口/)
    ok('legacy history directory browses and opens saved chunks')
  } finally {
    fs.rmSync(legacyDir, { recursive: true, force: true })
  }

  const client = fs.readFileSync(path.join(process.cwd(), 'src', 'client', 'index.js'), 'utf8')
  const knowledgeUi = client.slice(client.indexOf('function SakerKnowledgePage('), client.indexOf('function SakerFindingsTable('))
  assert.match(knowledgeUi, /knowledge\.list/)
  assert.match(knowledgeUi, /knowledge\.read/)
  assert.match(knowledgeUi, /knowledge\.import-text/)
  assert.match(knowledgeUi, /knowledge\.import-base64/)
  assert.match(knowledgeUi, /knowledge\.delete/)
  assert.match(knowledgeUi, /h\("textarea", \{ rows: 10/)
  assert.match(knowledgeUi, /新增笔记/)
  assert.match(knowledgeUi, /导入文档/)
  assert.match(knowledgeUi, /随包资料/)
  assert.match(knowledgeUi, /本机历史资料/)
  assert.match(knowledgeUi, /公共导入/)
  assert.match(knowledgeUi, /当前项目/)
  assert.match(knowledgeUi, /knowledge\.package-preview/)
  assert.match(knowledgeUi, /knowledge\.package-import/)
  assert.match(knowledgeUi, /knowledge\.package-batches/)
  assert.match(knowledgeUi, /knowledge\.package-rollback/)
  assert.match(knowledgeUi, /saker-kb-batches/)
  assert.match(knowledgeUi, /bundleCount/)
  assert.match(knowledgeUi, /row\.excerpt/)
  assert.match(knowledgeUi, /function chooseTab\(next\)/)
  assert.match(knowledgeUi, /setTab\(next\); setLoading\(true\); setOffset\(0\); setMatchedCount\(null\)/)
  assert.match(knowledgeUi, /pageBaseOffset > 0 \|\| nextOffset !== null/)
  assert.match(knowledgeUi, /setMatchedCount\(debounced \? Number\(value\.total \|\| 0\) : null\)/)
  assert.match(knowledgeUi, /搜索标题、正文或来源/)
  assert.match(knowledgeUi, /编辑知识/)
  assert.match(knowledgeUi, /确认删除/)
  assert.doesNotMatch(knowledgeUi, /查询偏好|项目资料工作区|应用到测试会话|公共公告/)
  const nativeSettings = client.slice(client.indexOf('function SakerNativeSettings('), client.indexOf('function apply(ctx)', client.indexOf('function SakerNativeSettings(')))
  assert.match(nativeSettings, /h\(SakerKnowledgePage,\{settingsMode:true/)
  assert.doesNotMatch(nativeSettings, /项目资料工作区|应用到测试会话|查询偏好/)
  assert.doesNotMatch(client, /className:'dsh-chat-method-select'/)
  const modeClient = fs.readFileSync(path.join(process.cwd(), 'plugins', 'dsh-mode-group', 'lib', 'client.js'), 'utf8')
  assert.match(modeClient, /aria-label": "会话模式："/)
  assert.match(modeClient, /Web 安全测试/)
  assert.match(modeClient, /通用对话/)
  ok('desktop knowledge and method panels expose the documented entry points')
} catch (error) {
  console.error(error.stack || error)
  process.exitCode = 1
} finally {
  fs.rmSync(home, { recursive: true, force: true })
}
function exists(relative) {
  return fs.existsSync(path.join(home, relative))
}
console.log(process.exitCode ? 'knowledge package checks failed' : `${checks} knowledge package checks passed`)
