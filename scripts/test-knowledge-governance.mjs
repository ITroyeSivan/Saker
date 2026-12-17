import './test-home-isolation.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js'
import {
  importKnowledgePackage, previewKnowledgePackage, rollbackKnowledgePackageBatch,
} from '../plugins/dsh-redteam-results/lib/knowledge-packages.js'
import {
  getKnowledgePackageBatch, indexKnowledgeEntry, knowledgeDocumentSnapshot, knowledgeIndexStatus, listKnowledgeEntries,
  listKnowledgePackageBatches, listKnowledgePackageImports,
} from '../plugins/dsh-redteam-results/lib/knowledge-index.js'

const root = path.resolve(import.meta.dirname, '..')
const casesRoot = fs.mkdtempSync(path.join(process.env.DSH_HOME, 'knowledge-governance-'))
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
      path: relative, sha256: sha(bytes), sourceId: item.sourceId || `gov:${index}`,
      identifier: item.identifier || 'CVE-2026-80001', title: item.title || `Entry ${index}`,
      sourceLabel: item.sourceLabel || 'Source A', product: item.product ?? 'Demo',
      version: item.version ?? '1.0', conditions: item.conditions ?? 'same',
      applicability: item.applicability ?? 'unknown', ...item.extra,
    })
  })
  files.unshift(['manifest.json', JSON.stringify({
    formatVersion: 1, publisher: 'Governance Fixture', packageVersion: '1', license: 'Internal test',
    contents, ...manifest,
  })])
  return zip(files)
}
function caseHome(name) {
  const home = path.join(casesRoot, name)
  fs.mkdirSync(home, { recursive: true })
  return home
}
function caseStore(name) {
  const home = caseHome(name)
  process.env.DSH_HOME = home
  const dbPath = path.join(home, 'redteam-results', 'results.db')
  const store = openStore(dbPath)
  return {
    home, store,
    ctx: { sessions: { get: id => id ? ({ id, header: { agentPreset: 'pentest' } }) : undefined },
      tools: { guard() {} }, web: {} },
  }
}
function counts(home, projectKey = '__public__', visibility = 'global') {
  return {
    visible: listKnowledgeEntries(projectKey, { home, visibility, limit: 100 }).rows.length,
    batches: listKnowledgePackageBatches(projectKey, { home, visibility }).length,
    history: listKnowledgePackageImports({ home }).length,
  }
}
const dispatchHome = home => path.join(home, 'redteam-results', 'knowledge')

let checks = 0
const ok = label => { checks += 1; console.log('ok ' + label) }
async function test(label, run) {
  try { await run(); ok(label) }
  catch (error) { console.error('FAIL ' + label + ': ' + (error.stack || error)); process.exitCode = 1 }
}

const clean = packageOf([{ sourceId: 'clean:1', title: 'Clean fixture', body: 'Clean body\n', applicability: 'applicable' }])

await test('K07 rejects all three confirmation fields when missing or whitespace', async () => {
  for (const mode of ['missing', 'blank', 'wrong-type-digest', 'wrong-type-revision']) {
    const { home, store, ctx } = caseStore(`k07-${mode}`)
    try {
      let payload
      if (mode === 'missing') {
        payload = { packageScope: 'public', base64: clean.toString('base64') }
      } else if (mode === 'blank') {
        payload = { packageScope: 'public', base64: clean.toString('base64'),
          expectedTargetKey: '   ', expectedPackageDigest: '   ', expectedIndexRevision: '   ' }
      } else {
        const preview = await dispatch(ctx, store, 'knowledge.package-preview', {
          packageScope: 'public', base64: clean.toString('base64'),
        })
        payload = { packageScope: 'public', base64: clean.toString('base64'),
          expectedTargetKey: preview.targetKey, expectedPackageDigest: preview.packageDigest,
          expectedIndexRevision: preview.indexRevision }
        if (mode === 'wrong-type-digest') payload.expectedPackageDigest = { value: preview.packageDigest }
        if (mode === 'wrong-type-revision') payload.expectedIndexRevision = 0
      }
      let refusal = ''
      try { await dispatch(ctx, store, 'knowledge.package-import', payload) }
      catch (error) { refusal = String(error.code || '') }
      assert.match(refusal, /^package_|^index_|^preview_/)
      assert.deepEqual(counts(dispatchHome(home)), { visible: 0, batches: 0, history: 0 })
    } finally { store.close() }
  }
})

await test('K07 rejects stale preview after another write and after project switch', async () => {
  const { home, store, ctx } = caseStore('k07-stale')
  try {
    const preview = await dispatch(ctx, store, 'knowledge.package-preview', { packageScope: 'public', base64: clean.toString('base64') })
    await dispatch(ctx, store, 'knowledge.import-text', {
      scope: 'public', visibility: 'global', sourceId: 'other:1', title: 'Other',
      text: 'Other write', sourceKind: 'local',
    })
    let code = ''
    try {
      await dispatch(ctx, store, 'knowledge.package-import', {
        packageScope: 'public', base64: clean.toString('base64'),
        expectedTargetKey: preview.targetKey, expectedPackageDigest: preview.packageDigest,
        expectedIndexRevision: preview.indexRevision,
      })
    } catch (error) { code = String(error.code || '') }
    assert.equal(code, 'index_changed')
    const knowledgeHome = dispatchHome(home)
    assert.equal(listKnowledgeEntries('__public__', { home: knowledgeHome, visibility: 'global' }).rows
      .filter(row => row.sourceId === 'clean:1').length, 0)
    assert.equal(listKnowledgePackageBatches('__public__', { home: knowledgeHome, visibility: 'global' }).length, 0)
    assert.equal(listKnowledgePackageImports({ home: knowledgeHome }).length, 0)
    const projectPreview = await dispatch(ctx, store, 'knowledge.package-preview', {
      sessionId: 'project-a', packageScope: 'project', base64: clean.toString('base64'),
    })
    const beforeB = counts(knowledgeHome, 'project-b', 'project')
    let targetCode = ''
    try {
      await dispatch(ctx, store, 'knowledge.package-import', {
        sessionId: 'project-b', packageScope: 'project', base64: clean.toString('base64'),
        expectedTargetKey: projectPreview.targetKey, expectedPackageDigest: projectPreview.packageDigest,
        expectedIndexRevision: projectPreview.indexRevision,
      })
    } catch (error) { targetCode = String(error.code || '') }
    assert.equal(targetCode, 'package_target_changed')
    assert.deepEqual(counts(knowledgeHome, 'project-b', 'project'), beforeB)
  } finally { store.close() }
})

await test('K07 two simultaneous submissions apply at most once', async () => {
  const { home, store, ctx } = caseStore('k07-concurrent')
  try {
    const preview = await dispatch(ctx, store, 'knowledge.package-preview', { packageScope: 'public', base64: clean.toString('base64') })
    const payload = {
      packageScope: 'public', base64: clean.toString('base64'),
      expectedTargetKey: preview.targetKey, expectedPackageDigest: preview.packageDigest,
      expectedIndexRevision: preview.indexRevision,
    }
    const stub = path.join(root, 'scripts', 'test-stub-register.mjs')
    const workerSource = `
      import { parentPort, workerData } from 'node:worker_threads';
      const { pathToFileURL } = await import('node:url');
      process.env.DSH_HOME = workerData.home;
      const index = await import(pathToFileURL(workerData.index).href);
      const gov = await import(pathToFileURL(workerData.packages).href);
      const store = index.openStore(workerData.dbPath);
      let result;
      try { result = await index.dispatch({}, store, 'knowledge.package-import', workerData.payload); result = { ok: true, imported: result.imported }; }
      catch (error) { result = { ok: false, code: error.code || String(error.message || error) }; }
      finally { store.close(); }
      parentPort.postMessage(result);
    `
    const runWorker = () => new Promise((resolve, reject) => {
      const worker = new Worker(workerSource, {
        eval: true, execArgv: ['--import', pathToFileURL(stub).href],
        workerData: {
          home, dbPath: path.join(home, 'redteam-results', 'results.db'), payload,
          index: path.join(root, 'plugins', 'dsh-redteam-results', 'lib', 'index.js'),
          packages: path.join(root, 'plugins', 'dsh-redteam-results', 'lib', 'knowledge-packages.js'),
        },
        env: { ...process.env, DSH_HOME: home, SAKER_TEST_HOME_PROCESS: String(process.pid) },
      })
      worker.once('message', resolve)
      worker.once('error', reject)
    })
    const results = await Promise.all([runWorker(), runWorker()])
    assert.equal(results.filter(row => row.ok).length, 1, JSON.stringify(results))
    const knowledgeHome = dispatchHome(home)
    assert.equal(counts(knowledgeHome).visible, 1)
    assert.equal(counts(knowledgeHome).batches, 1)
    assert.equal(counts(knowledgeHome).history, 1)
  } finally { store.close() }
})

await test('K04 marks both sides only for comparable contradictory claims', async () => {
  const home = caseHome('k04-rules')
  try {
    const base = { sourceId: 'a:1', sourceLabel: 'A', identifier: 'CVE-2026-81001', product: 'Widget', version: '<= 4.2', conditions: 'same' }
    importKnowledgePackage(packageOf([{ ...base, applicability: 'applicable' }]), { home })
    const mirror = previewKnowledgePackage(packageOf([{ ...base, sourceId: 'b:1', sourceLabel: 'B', applicability: 'applicable' }]), { home })
    assert.equal(mirror.rows[0].applicability, 'applicable')
    const missingChannel = previewKnowledgePackage(packageOf([{
      ...base, sourceId: 'b:1', sourceLabel: 'B', applicability: 'not-applicable', extra: { channel: 'npm' },
    }]), { home })
    assert.equal(missingChannel.rows[0].applicability, 'not-applicable')
    assert.match(missingChannel.rows[0].comparisonNote, /待核|渠道/)
    const disjointVersion = previewKnowledgePackage(packageOf([{
      ...base, sourceId: 'b:1', sourceLabel: 'B', applicability: 'not-applicable', version: '>= 5.0',
    }]), { home })
    assert.equal(disjointVersion.rows[0].applicability, 'not-applicable')
    const explicitConflict = previewKnowledgePackage(packageOf([{
      ...base, sourceId: 'b:1', sourceLabel: 'B', applicability: 'not-applicable',
    }], { allowCrossSourceConflict: true }), { home })
    assert.equal(explicitConflict.rows[0].applicability, 'source-conflict')
    assert.equal(listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
      .find(row => row.sourceId === 'a:1').applicability, 'applicable')

    const channelHome = caseHome('k04-channel')
    importKnowledgePackage(packageOf([{
      ...base, sourceId: 'c:a', applicability: 'applicable', extra: { channel: 'npm' },
    }]), { home: channelHome })
    const differentChannel = previewKnowledgePackage(packageOf([{
      ...base, sourceId: 'c:b', sourceLabel: 'B', applicability: 'not-applicable', extra: { channel: 'pypi' },
    }]), { home: channelHome })
    assert.equal(differentChannel.rows[0].applicability, 'not-applicable')
    const sameChannel = previewKnowledgePackage(packageOf([{
      ...base, sourceId: 'c:b', sourceLabel: 'B', applicability: 'not-applicable', extra: { channel: 'npm' },
    }]), { home: channelHome })
    assert.equal(sameChannel.rows[0].applicability, 'source-conflict')
  } finally {}
})

await test('K04 conflict persists symmetrically and clears on withdrawal or rollback', async () => {
  const home = caseHome('k04-lifecycle')
  try {
    const base = { identifier: 'CVE-2026-82001', sourceLabel: 'A', product: 'Widget', version: '1.0', conditions: 'same' }
    const a = packageOf([{ ...base, sourceId: 'a:1', applicability: 'applicable' }])
    const b = packageOf([{ ...base, sourceId: 'b:1', sourceLabel: 'B', applicability: 'not-applicable' }])
    importKnowledgePackage(a, { home })
    const importedB = importKnowledgePackage(b, { home })
    let rows = listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
    assert.deepEqual(rows.map(row => row.applicability).sort(), ['source-conflict', 'source-conflict'])
    const rolled = rollbackKnowledgePackageBatch(importedB.batchId, { home })
    assert.equal(rolled.state, 'rolled_back')
    rows = listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
    assert.equal(rows.find(row => row.sourceId === 'a:1').applicability, 'applicable')
    importKnowledgePackage(b, { home })
    const withdrawn = packageOf([{ ...base, sourceId: 'b:1', sourceLabel: 'B', applicability: 'not-applicable', extra: { withdrawn: true } }])
    importKnowledgePackage(withdrawn, { home })
    rows = listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
    assert.equal(rows.find(row => row.sourceId === 'a:1').applicability, 'applicable')
    assert.equal(rows.find(row => row.sourceId === 'b:1').withdrawn, true)
  } finally {}
})

await test('K04 rejected package rows do not suppress a valid conflict', async () => {
  const home = caseHome('k04-rejected')
  try {
    const base = { identifier: 'CVE-2026-83001', sourceLabel: 'A', product: 'Widget', version: '1.0', conditions: 'same' }
    importKnowledgePackage(packageOf([{ ...base, sourceId: 'a:1', applicability: 'applicable' }]), { home })
    const bad = zip([
      ['manifest.json', JSON.stringify({ formatVersion: 1, publisher: 'X', packageVersion: '1', contents: [
        { path: 'bad.md', sha256: '0'.repeat(64), sourceId: 'bad:1', identifier: 'CVE-2026-83001', applicability: 'not-applicable' },
        { path: 'good.md', sha256: sha(Buffer.from('good')), sourceId: 'b:1', identifier: 'CVE-2026-83001',
          sourceLabel: 'B', title: 'Good', product: 'Widget', version: '1.0', conditions: 'same', applicability: 'not-applicable' },
      ] })],
      ['bad.md', 'bad'], ['good.md', 'good'],
    ])
    const preview = previewKnowledgePackage(bad, { home })
    assert.equal(preview.counts.rejected, 1)
    assert.equal(preview.rows[1].applicability, 'source-conflict')
    importKnowledgePackage(bad, { home, acknowledgeRejected: true })
    const rows = listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
    assert.deepEqual(rows.map(row => row.applicability).sort(), ['source-conflict', 'source-conflict'])
  } finally {}
})

await test('K08 normalizes line endings without losing spacing and detects metadata changes', async () => {
  const home = caseHome('k08-normalization')
  try {
    const crlf = packageOf([{ sourceId: 'n:1', title: 'Normalized', body: 'line one\r\n  indented  \r\n\u0000end\r' }])
    const first = previewKnowledgePackage(crlf, { home })
    assert.equal(first.counts.new, 1)
    importKnowledgePackage(crlf, { home, expectedTargetKey: first.targetKey,
      expectedPackageDigest: first.packageDigest, expectedIndexRevision: first.indexRevision })
    const lf = packageOf([{ sourceId: 'n:1', title: 'Normalized', body: 'line one\n  indented  \nend\n' }])
    const second = previewKnowledgePackage(lf, { home })
    assert.equal(second.counts.same, 1)
    const same = importKnowledgePackage(lf, { home, expectedTargetKey: second.targetKey,
      expectedPackageDigest: second.packageDigest, expectedIndexRevision: second.indexRevision })
    assert.equal(same.imported, 0)
    assert.equal(same.batchId, '')
    assert.equal(listKnowledgePackageBatches('__public__', { home, visibility: 'global' }).length, 1)
    const metadata = packageOf([{ sourceId: 'n:1', title: 'Normalized', body: 'line one\n  indented  \nend\n', extra: { fixedVersion: '2.0' } }])
    const changed = previewKnowledgePackage(metadata, { home })
    assert.equal(changed.counts.update, 1)
  } finally {}
})

await test('K08 metadata-only edits update only the affected item and rollback keeps later edits', async () => {
  const home = caseHome('k08-meta')
  try {
    const base = packageOf([
      { sourceId: 'm:1', title: 'One', body: 'one', extra: { fixedVersion: '1.0' } },
      { sourceId: 'm:2', title: 'Two', body: 'two', extra: { fixedVersion: '1.0' } },
    ])
    const first = previewKnowledgePackage(base, { home })
    const imported = importKnowledgePackage(base, { home, expectedTargetKey: first.targetKey,
      expectedPackageDigest: first.packageDigest, expectedIndexRevision: first.indexRevision })
    const next = packageOf([
      { sourceId: 'm:1', title: 'One', body: 'one', extra: { fixedVersion: '1.1' } },
      { sourceId: 'm:2', title: 'Two', body: 'two', extra: { fixedVersion: '1.0' } },
    ])
    const p = previewKnowledgePackage(next, { home })
    assert.equal(p.counts.update, 1)
    assert.equal(p.counts.same, 1)
    const updated = importKnowledgePackage(next, { home, expectedTargetKey: p.targetKey,
      expectedPackageDigest: p.packageDigest, expectedIndexRevision: p.indexRevision })
    assert.equal(updated.imported, 1)
    const rolled = rollbackKnowledgePackageBatch(updated.batchId, { home })
    assert.equal(rolled.restored, 1)
    const current = listKnowledgeEntries('__public__', { home, visibility: 'global' }).rows
    assert.equal(current.find(row => row.sourceId === 'm:1').announcement.fixedVersion, '1.0')
    assert.equal(current.find(row => row.sourceId === 'm:2').announcement.fixedVersion, '1.0')
    assert(imported.batchId)
  } finally {}
})

await test('K07 confirmation UI preserves preview and offers a real re-preview action', async () => {
  const source = fs.readFileSync(path.join(root, 'src', 'client', 'index.js'), 'utf8')
  const page = source.slice(source.indexOf('function SakerKnowledgePage(props)'),
    source.indexOf('\nfunction SakerFindingsTable(', source.indexOf('function SakerKnowledgePage(props)')))
  assert.match(source, /function knowledgePackageErrorMessage\(error\)/)
  assert.match(source, /资料或目标已变化，请重新预览/)
  assert.match(page, /function rePreviewPackage\(\)/)
  assert.match(page, /onClick: rePreviewPackage/)
  assert.match(page, /资料包没有变化，未创建新批次/)
  assert.match(page, /preview\.base64/)
  assert.match(page, /rootIdRef\.current !== targetRoot/)
})

await test('X05 rollback receipts replay without recounting and a damaged snapshot blocks mutation', async () => {
  const home = caseHome('x05-receipt')
  const pkg = packageOf([{ sourceId: 'r:1', title: 'Receipt', body: 'receipt body' }])
  const first = previewKnowledgePackage(pkg, { home })
  const imported = importKnowledgePackage(pkg, { home, expectedTargetKey: first.targetKey,
    expectedPackageDigest: first.packageDigest, expectedIndexRevision: first.indexRevision })
  const one = rollbackKnowledgePackageBatch(imported.batchId, { home, operationId: 'op-1' })
  assert.equal(one.outcome, 'complete')
  assert.equal(one.removed, 1)
  const replay = rollbackKnowledgePackageBatch(imported.batchId, { home, operationId: 'op-1' })
  assert.equal(replay.replayed, true)
  assert.equal(replay.removed, 1)
  assert.equal(replay.batchId, imported.batchId)
  const pkg2 = packageOf([{ sourceId: 'r:2', title: 'Damaged', body: 'damaged body' }])
  const p2 = previewKnowledgePackage(pkg2, { home })
  const imp2 = importKnowledgePackage(pkg2, { home, expectedTargetKey: p2.targetKey,
    expectedPackageDigest: p2.packageDigest, expectedIndexRevision: p2.indexRevision })
  fs.writeFileSync(getKnowledgePackageBatch(imp2.batchId, { home }).snapshotPath, 'not-json')
  const blocked = rollbackKnowledgePackageBatch(imp2.batchId, { home })
  assert.equal(blocked.outcome, 'blocked')
  assert.equal(blocked.conflicts[0].reason, 'snapshot-missing')
  const row = knowledgeDocumentSnapshot('__public__', 'r:2', { home, visibility: 'global' })
  assert.equal(row.existed, true)
})

await test('X04 direct editor patches keep provenance, declarations and reject explicit empty titles', async () => {
  const { home, store, ctx } = caseStore('x04-editor-patch')
  try {
    const pkg = packageOf([{
      sourceId: 'edit:1', identifier: 'CVE-2026-88001', title: 'Original title', body: 'Original body',
      sourceLabel: 'Source A', product: 'Demo', version: '1.0', conditions: 'same',
      applicability: 'applicable',
      extra: { channel: 'npm', fixedVersion: '1.2', sourceUrl: 'https://example.invalid/a',
        publishedAt: '2026-12-15' },
    }])
    const preview = await dispatch(ctx, store, 'knowledge.package-preview', {
      packageScope: 'public', base64: pkg.toString('base64'),
    })
    await dispatch(ctx, store, 'knowledge.package-import', {
      packageScope: 'public', base64: pkg.toString('base64'),
      expectedTargetKey: preview.targetKey, expectedPackageDigest: preview.packageDigest,
      expectedIndexRevision: preview.indexRevision,
    })
    const knowledgeHome = dispatchHome(home)
    const before = knowledgeDocumentSnapshot('__public__', 'edit:1', {
      home: knowledgeHome, visibility: 'global',
    })
    assert.equal(before.sourceKind, 'announcement')
    assert.equal(before.sourceLabel, 'Source A')
    assert.equal(before.metadata.announcement.fixedVersion, '1.2')
    await dispatch(ctx, store, 'knowledge.import-text', {
      scope: 'public', visibility: 'global', sourceId: 'edit:1',
      title: 'Edited title', text: 'Edited body', rollbackOnIndexError: true,
    })
    const after = knowledgeDocumentSnapshot('__public__', 'edit:1', {
      home: knowledgeHome, visibility: 'global',
    })
    assert.equal(after.title, 'Edited title')
    assert.equal(after.text, 'Edited body')
    assert.equal(after.sourceKind, 'announcement')
    assert.equal(after.sourceLabel, 'Source A')
    assert.equal(after.sourceUrl, 'https://example.invalid/a')
    assert.equal(after.product, 'Demo')
    assert.equal(after.version, '1.0')
    assert.equal(after.sourceDate, '2026-12-15')
    assert.equal(after.applicability, 'applicable')
    assert.equal(after.metadata.announcement.fixedVersion, '1.2')
    assert.equal(after.metadata.announcement.channel, 'npm')
    assert.equal(after.metadata.announcement.conditions, 'same')

    let refusal = ''
    try {
      await dispatch(ctx, store, 'knowledge.import-text', {
        scope: 'public', visibility: 'global', sourceId: 'edit:1',
        title: '', text: 'Should not save', rollbackOnIndexError: true,
      })
    } catch (error) { refusal = String(error.message || error) }
    assert.match(refusal, /标题/)
    const unchanged = knowledgeDocumentSnapshot('__public__', 'edit:1', {
      home: knowledgeHome, visibility: 'global',
    })
    assert.equal(unchanged.title, 'Edited title')
    assert.equal(unchanged.text, 'Edited body')

    const badDate = packageOf([{
      sourceId: 'edit:bad-date', title: 'Bad date', body: 'Body', extra: { publishedAt: '2026-02-30' },
    }])
    const badPreview = previewKnowledgePackage(badDate, { home: knowledgeHome })
    assert.equal(badPreview.counts.rejected, 1)
    assert.match(badPreview.rows[0].reasons.join(' '), /日期/)
    const clientSource = fs.readFileSync(path.join(root, 'src', 'client', 'index.js'), 'utf8')
    assert.match(clientSource, /sourceLabel: editor\.sourceLabel/)
    assert.match(clientSource, /rollbackOnIndexError: true/)
    assert.match(clientSource, /value\.source\.indexError/)
  } finally { store.close() }
})

if (process.exitCode) console.error('knowledge governance checks failed')
else console.log(`${checks} knowledge governance checks passed`)
