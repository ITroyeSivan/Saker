import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  importKnowledgePackage, knowledgePackageImports, previewKnowledgePackage,
} from '../plugins/dsh-redteam-results/lib/knowledge-packages.js'
import {
  listKnowledgeEntries, knowledgeIndexStatus, readKnowledgeIndexRef, searchKnowledgeIndex,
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
    home, expectedPackageDigest: first.packageDigest, expectedIndexRevision: first.indexRevision,
  })
  assert.equal(imported.imported, 1)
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

  const repeated = importKnowledgePackage(packageBuffer('2026.12.1', firstBody), {
    home, expectedPackageDigest: previewKnowledgePackage(packageBuffer('2026.12.1', firstBody), { home }).packageDigest,
  })
  assert.equal(repeated.counts.same, 1)
  assert.equal(repeated.imported, 0)
  assert.equal(knowledgeIndexStatus('__public__', { home }).documents, 1)
  ok('repeated package is idempotent')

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

  const secondSource = packageBuffer('2026.12.3', '# OTHER\n\nCVE-2026-12345 另一来源。\n', {
    sourceId: 'other:SA-9', sourceLabel: 'Other CERT', title: '另一机构同编号公告', product: 'Acme Gateway',
  })
  const conflict = importKnowledgePackage(secondSource, { home })
  assert.equal(conflict.counts.new, 1)
  assert.equal(conflict.rows[0].applicability, 'source-conflict')
  ok('same identifier from another source is marked source-conflict')

  const withdrawn = packageBuffer('2026.12.4', revisedBody, { withdrawn: true })
  const withdrawal = importKnowledgePackage(withdrawn, { home })
  assert.equal(withdrawal.rows[0].withdrawn, true)
  const withdrawnList = listKnowledgeEntries('__public__', { home, visibility: 'global' })
  assert.equal(withdrawnList.rows.find(row => row.sourceId === 'acme:SA-2026-001').withdrawn, true)
  ok('withdrawal keeps the record and marks the version withdrawn')

  assert.equal(knowledgePackageImports({ home }).length > 0, true)
  ok('package import history is recorded')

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
  assert.match(knowledgeUi, /我的知识/)
  assert.match(knowledgeUi, /内置资料/)
  assert.match(knowledgeUi, /row\.excerpt/)
  assert.match(knowledgeUi, /function chooseSourceMode\(next\)/)
  assert.match(knowledgeUi, /setRows\(\[\]\); setLoading\(true\); setOffset\(0\)/)
  assert.match(knowledgeUi, /setMatchedCount\(debounced \? total : null\)/)
  assert.match(knowledgeUi, /搜索标题、正文或来源/)
  assert.match(knowledgeUi, /编辑知识/)
  assert.match(knowledgeUi, /确认删除/)
  assert.doesNotMatch(knowledgeUi, /查询偏好|项目资料工作区|应用到测试会话|经验|公共公告|历史资料/)
  const nativeSettings = client.slice(client.indexOf('function SakerNativeSettings('), client.indexOf('function apply(ctx)', client.indexOf('function SakerNativeSettings(')))
  assert.match(nativeSettings, /h\(SakerKnowledgePage,\{settingsMode:true\}\)/)
  assert.doesNotMatch(nativeSettings, /项目资料工作区|应用到测试会话|查询偏好/)
  assert.match(client, /className:'dsh-chat-method-select'/)
  assert.match(client, /Web 安全测试/)
  assert.match(client, /通用对话/)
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
