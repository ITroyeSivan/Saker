import './test-home-isolation.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join, resolve } from 'node:path'
import {
  legacyKnowledgeStatus, listLegacyKnowledge, mergeKnowledgeSearch, readLegacyKnowledgeRef, searchLegacyKnowledge,
} from '../plugins/dsh-redteam-results/lib/legacy-knowledge.js'
import { indexKnowledgeEntry, readKnowledgeIndexRef, searchKnowledgeIndex } from '../plugins/dsh-redteam-results/lib/knowledge-index.js'

const root = resolve(import.meta.dirname, '..')
const fixtureDir = mkdtempSync(join(resolve(root, '..', '_ref', 'tmp'), 'legacy-ref-'))
const dbPath = join(fixtureDir, 'knowledge.sqlite')
const db = new DatabaseSync(dbPath)
db.exec(`CREATE TABLE knowledge_docs(source_id,path,sha1,version_conditions,product_aliases);
INSERT INTO knowledge_docs VALUES ('fixture','sample.md','revision1','','');
CREATE VIRTUAL TABLE knowledge_chunks USING fts5(source_id UNINDEXED,path UNINDEXED,title,heading,body,start_line UNINDEXED,end_line UNINDEXED);
INSERT INTO knowledge_chunks VALUES ('fixture','sample.md','sample','part1','甲 旧版',1,1);
INSERT INTO knowledge_chunks VALUES ('fixture','sample.md','sample','part2','乙 release 😀',1,1);`)
db.close()

try {
  const hit = searchLegacyKnowledge('release', { limit: 1 }, { legacyDbPath: dbPath }).rows[0]
  assert.equal(hit.section, 'part2')
  const opened = readLegacyKnowledgeRef(hit.ref, { maxBytes: 64 }, { legacyDbPath: dbPath })
  assert.equal(opened.section, 'part2')
  assert.match(opened.text, /release/)
  console.log('ok   search result opens the same chunk')

  const decoded = JSON.parse(Buffer.from(hit.ref.replace(/^legacy:/, ''), 'base64url').toString('utf8'))
  delete decoded.chunkRowId
  const oldRef = 'legacy:' + Buffer.from(JSON.stringify(decoded)).toString('base64url')
  assert.throws(() => readLegacyKnowledgeRef(oldRef, {}, { legacyDbPath: dbPath }),
    error => error.code === 'ref_ambiguous' && error.candidates.length === 2)
  console.log('ok   old ambiguous ref is rejected instead of taking the first chunk')

  assert.throws(() => readLegacyKnowledgeRef(hit.ref, { maxBytes: 1 }, { legacyDbPath: dbPath }),
    error => error.code === 'knowledge-budget-too-small')
  console.log('ok   insufficient byte budget fails explicitly instead of stalling')

  const cursor = readLegacyKnowledgeRef(hit.ref, { maxBytes: 8 }, { legacyDbPath: dbPath }).nextCursor
  if (cursor) {
    const decodedCursor = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    decodedCursor.chunkRowId = 999999
    const badCursor = Buffer.from(JSON.stringify(decodedCursor)).toString('base64url')
    assert.throws(() => readLegacyKnowledgeRef(hit.ref, { cursor: badCursor }, { legacyDbPath: dbPath }),
      error => error.code === 'cursor_expired')
    console.log('ok   cursor bound to another chunk is rejected')
  }

  indexKnowledgeEntry({ projectKey: 'fixture-project', sourceId: 'tiny-index', title: 'Tiny 中文', text: '😀' })
  const tinyHit = searchKnowledgeIndex('fixture-project', { query: 'Tiny 中文' }).rows[0]
  assert.ok(tinyHit)
  assert.throws(() => readKnowledgeIndexRef(tinyHit.ref, { maxBytes: 1 }, { projectKey: 'fixture-project' }),
    error => error.code === 'knowledge-budget-too-small')
  console.log('ok   new index rejects an insufficient byte budget instead of stalling')

  // K10: UTF-8 byte budgets 1-4 advance or fail explicitly; bad offsets are rejected.
  const utfDb = new DatabaseSync(dbPath)
  utfDb.exec(`INSERT INTO knowledge_docs VALUES ('utf8doc','utf8.md','rev-utf8','','');
INSERT INTO knowledge_chunks VALUES ('utf8doc','utf8.md','utf8','h','甲😀乙',1,1);
INSERT INTO knowledge_docs VALUES ('emoji','emoji.md','rev-emoji','','');
INSERT INTO knowledge_chunks VALUES ('emoji','emoji.md','emoji','h','😀甲',1,1);`)
  utfDb.close()
  const utf8Hit = searchLegacyKnowledge('utf8', { limit: 1 }, { legacyDbPath: dbPath }).rows[0]
  assert(utf8Hit)
  for (const maxBytes of [1, 2]) {
    assert.throws(() => readLegacyKnowledgeRef(utf8Hit.ref, { maxBytes }, { legacyDbPath: dbPath }),
      error => error.code === 'knowledge-budget-too-small')
  }
  const three = readLegacyKnowledgeRef(utf8Hit.ref, { maxBytes: 3 }, { legacyDbPath: dbPath })
  assert.equal(three.text, '甲')
  assert.equal(three.complete, false)
  assert(three.nextCursor)
  const four = readLegacyKnowledgeRef(utf8Hit.ref, { maxBytes: 4 }, { legacyDbPath: dbPath })
  assert.equal(four.bytes, 3, 'a 4-byte budget must still stop on a complete character instead of stalling')
  assert(four.nextCursor)
  const emojiHit = searchLegacyKnowledge('emoji', { limit: 1 }, { legacyDbPath: dbPath }).rows[0]
  for (const maxBytes of [1, 2, 3]) {
    assert.throws(() => readLegacyKnowledgeRef(emojiHit.ref, { maxBytes }, { legacyDbPath: dbPath }),
      error => error.code === 'knowledge-budget-too-small')
  }
  assert.equal(readLegacyKnowledgeRef(emojiHit.ref, { maxBytes: 4 }, { legacyDbPath: dbPath }).text, '😀')
  const badOffset = JSON.parse(Buffer.from(three.nextCursor, 'base64url').toString('utf8'))
  badOffset.offset = 9999
  assert.throws(() => readLegacyKnowledgeRef(utf8Hit.ref, {
    cursor: Buffer.from(JSON.stringify(badOffset)).toString('base64url'),
  }, { legacyDbPath: dbPath }), error => error.code === 'cursor_expired')
  console.log('ok   UTF-8 budgets 1-4 advance or fail explicitly and bad offsets are rejected')

  // K11: missing db, empty db, missing table, normal no-match, limit=1 and partial source failure are distinct.
  const k11Dir = mkdtempSync(join(resolve(root, '..', '_ref', 'tmp'), 'legacy-k11-'))
  try {
    const missing = join(k11Dir, 'missing.sqlite')
    assert.equal(legacyKnowledgeStatus({ legacyDbPath: missing }).status, 'missing')
    assert.equal(listLegacyKnowledge({}, { legacyDbPath: missing }).available, false)
    assert.equal(searchLegacyKnowledge('sample', {}, { legacyDbPath: missing }), null)

    const emptyDb = new DatabaseSync(join(k11Dir, 'empty.sqlite'))
    emptyDb.exec(`CREATE TABLE knowledge_docs(source_id,path,sha1,version_conditions,product_aliases);
CREATE VIRTUAL TABLE knowledge_chunks USING fts5(source_id UNINDEXED,path UNINDEXED,title,heading,body,start_line UNINDEXED,end_line UNINDEXED);`)
    emptyDb.close()
    const emptyStatus = legacyKnowledgeStatus({ legacyDbPath: join(k11Dir, 'empty.sqlite') })
    assert.equal(emptyStatus.status, 'ready')
    assert.equal(emptyStatus.documents, 0)
    assert.equal(listLegacyKnowledge({}, { legacyDbPath: join(k11Dir, 'empty.sqlite') }).rows.length, 0)
    assert.equal(searchLegacyKnowledge('sample', {}, { legacyDbPath: join(k11Dir, 'empty.sqlite') }).status, 'no_match')

    const missingTableDb = new DatabaseSync(join(k11Dir, 'missing-table.sqlite'))
    missingTableDb.exec('CREATE TABLE knowledge_docs(source_id,path,sha1,version_conditions,product_aliases);')
    missingTableDb.close()
    const badStatus = legacyKnowledgeStatus({ legacyDbPath: join(k11Dir, 'missing-table.sqlite') })
    assert.equal(badStatus.status, 'schema_invalid')
    assert.equal(badStatus.available, false)
    assert.match(badStatus.error, /no such table/i)
    assert.equal(listLegacyKnowledge({}, { legacyDbPath: join(k11Dir, 'missing-table.sqlite') }).ok, false)
    const badSearch = searchLegacyKnowledge('sample', {}, { legacyDbPath: join(k11Dir, 'missing-table.sqlite') })
    assert.equal(badSearch.status, 'error')
    assert.equal(badSearch.code, 'legacy_schema_invalid')

    const noResult = searchLegacyKnowledge('不存在-xyz', {}, { legacyDbPath: dbPath })
    assert.equal(noResult.status, 'no_match')
    assert.equal(noResult.ok, true)
    const limited = searchLegacyKnowledge('sample', { limit: 1 }, { legacyDbPath: dbPath })
    assert.equal(limited.status, 'hits')
    assert.equal(limited.rows.length, 1)

    const primary = { ok: true, status: 'hits', indexRevision: 'local:1', rows: [
      { title: '正常来源', section: '正文', sourceLabel: '主索引', ref: 'primary:1' },
    ] }
    const partial = mergeKnowledgeSearch(primary, { status: 'error', code: 'legacy_schema_invalid', error: 'no such table', rows: [] }, 3072, 1)
    assert.equal(partial.ok, true)
    assert.equal(partial.status, 'hits')
    assert.equal(partial.rows.length, 1)
    assert.equal(partial.legacyError.code, 'legacy_schema_invalid')
    const onlyError = mergeKnowledgeSearch({ ok: false, status: 'error', error: 'primary down', rows: [] },
      { status: 'error', code: 'legacy_schema_invalid', error: 'no such table', rows: [] }, 3072, 1)
    assert.equal(onlyError.ok, false)
    assert.equal(onlyError.status, 'partial_error')
    assert.equal(onlyError.primaryError.error, 'primary down')
    assert.equal(onlyError.legacyError.code, 'legacy_schema_invalid')
    console.log('ok   missing/empty/schema error/no-match/limit=1 and partial failures are distinct')
  } finally {
    rmSync(k11Dir, { recursive: true, force: true })
  }

} finally {
  rmSync(fixtureDir, { recursive: true, force: true })
}
