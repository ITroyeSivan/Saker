import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js'
import { workbenchQuery } from '../plugins/dsh-redteam-results/lib/workbench.js'
import { readExecutionReceipt, stampExecutionReceiptCheck } from '../plugins/dsh-redteam-results/lib/execution-receipts.js'
import { materialsDetail } from '../plugins/dsh-redteam-results/lib/materials-view.js'

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

await test('执行详情返回请求/响应并与列表行关联，秘密已遮蔽', () => {
  const store = openStore(':memory:')
  try {
    const rootId = 'execution-detail-root'
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://example.com', budget: { workers: 0 } })
    const request = 'GET /api/export?tenant=B HTTP/1.1\r\nHost: example.com\r\nAuthorization: Bearer top-secret-token\r\nCookie: sid=abc123\r\n\r\n'
    const responseHead = 'HTTP/1.1 403 Forbidden\r\nSet-Cookie: sid=server-secret\r\nContent-Type: application/json\r\n\r\n'
    store.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)').run(
      rootId, 'execution-detail-1',
      JSON.stringify({
        request, responseHead, responseBodyBase64: Buffer.from('{"error":"forbidden"}').toString('base64'),
        status: 403, outcome: 'response', responseBytes: 21, completedAt: '2026-11-14T00:00:00.000Z',
        identity: { name: 'Account A' }, source: 'host-http-execution',
      }),
    )
    const listed = workbenchQuery({}, store, { kind: 'execution.records', context: { rootId } }).data
    assert.ok(listed.some(row => row.kind === 'http' && row.id === 'execution-detail-1'))
    const detail = workbenchQuery({}, store, {
      kind: 'execution.detail', context: { rootId, executionId: 'execution-detail-1', executionKind: 'http' },
    }).data
    assert.equal(detail.status, 403)
    assert.equal(detail.identity, 'Account A')
    assert.match(detail.request, /Authorization: \*\*\*/)
    assert.doesNotMatch(detail.request, /top-secret-token/)
    assert.match(detail.request, /Cookie: \*\*\*/)
    assert.match(detail.responseHead, /Set-Cookie: \*\*\*/)
    assert.doesNotMatch(detail.responseHead, /server-secret/)
    assert.equal(detail.responseBody, '{"error":"forbidden"}')
    assert.equal(detail.bytes, 21)
    assert.ok(detail.refs.some(ref => ref.kind === 'receipt' && ref.id === 'execution-detail-1'))
  } finally { store.db.close() }
})

await test('执行详情拒绝不存在的回执', () => {
  const store = openStore(':memory:')
  try {
    startTaskPolicy(store, 'execution-detail-empty', { mode: 'regular', target: 'https://example.com', budget: { workers: 0 } })
    assert.throws(() => workbenchQuery({}, store, {
      kind: 'execution.detail', context: { rootId: 'execution-detail-empty', executionId: 'missing', executionKind: 'http' },
    }), /not found/)
  } finally { store.db.close() }
})

const sha256 = value => createHash('sha256').update(value).digest('hex')
const responseDigest = (head, body) => sha256(Buffer.concat([Buffer.from(head), body]))
const requestPacket = (target = '/api') =>
  `GET ${target} HTTP/1.1\r\nHost: example.com\r\nAccept: text/plain\r\n\r\n`
function receiptFixture(overrides = {}) {
  const request = overrides.request ?? requestPacket()
  const status = overrides.status === undefined ? 200 : overrides.status
  const responseHead = overrides.responseHead
    ?? (status === null ? '' : `HTTP/1.1 ${status} ${status === 404 ? 'Not Found' : status === 204 ? 'No Content' : 'OK'}\r\nContent-Type: text/plain\r\n\r\n`)
  const body = Buffer.from(overrides.body ?? 'fixture body')
  const hasBody = overrides.hasBody !== false
  const capturedBytes = Object.prototype.hasOwnProperty.call(overrides, 'capturedBytes')
    ? overrides.capturedBytes : body.length
  const responseBytes = Object.prototype.hasOwnProperty.call(overrides, 'responseBytes')
    ? overrides.responseBytes : body.length
  const record = {
    id: overrides.id ?? 'receipt-fixture', request, responseHead,
    ...(hasBody ? { responseBodyBase64: body.toString('base64') } : {}),
    status, outcome: overrides.outcome ?? (status === null ? 'timeout' : 'response'),
    capturedBytes, responseBytes,
    completedAt: '2026-11-30T00:00:00.000Z', source: overrides.source ?? 'host-http-execution',
    ...(overrides.requestId ? { requestId: overrides.requestId } : {}),
    ...(overrides.requestRevision ? { requestRevision: overrides.requestRevision } : {}),
    ...(overrides.requestBasis ? { requestBasis: overrides.requestBasis } : {}),
  }
  if (overrides.hashes !== false) {
    record.requestSha256 = sha256(request)
    record.responseSha256 = responseDigest(responseHead, body)
  }
  return { ...record, ...overrides.extra }
}
function insertReceipt(store, sessionId, record) {
  if (record.receiptCheckVersion === undefined) stampExecutionReceiptCheck(record)
  store.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)')
    .run(sessionId, record.id, JSON.stringify(record))
}
function executionDetail(store, rootId, id) {
  return workbenchQuery({}, store, {
    kind: 'execution.detail', context: { rootId, executionId: id, executionKind: 'http' },
  }).data
}
const projectionFields = ['status', 'statusCode', 'statusState', 'statusValue', 'receiptCheck',
  'capturedBytes', 'responseBytes', 'partialResponse', 'requestVersionState',
  'integrityValid']

await test('HTTP 状态、回执校验、采集字节和预览各自独立且列表详情同口径', () => {
  const store = openStore(':memory:')
  try {
    const rootId = 'receipt-semantics-root'
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://example.com', budget: { workers: 0 } })
    insertReceipt(store, rootId, receiptFixture({ id: 'partial-200', status: 200,
      body: 'A'.repeat(16), capturedBytes: 16, responseBytes: 48 }))
    insertReceipt(store, rootId, receiptFixture({ id: 'passed-404', status: 404,
      request: requestPacket('/missing'), body: 'not-found-18-bytes', capturedBytes: 18, responseBytes: 18 }))
    insertReceipt(store, rootId, receiptFixture({ id: 'missing-200', status: 200, hasBody: false,
      body: 'unavailable', capturedBytes: 16, responseBytes: 48 }))
    insertReceipt(store, rootId, receiptFixture({ id: 'unchecked-200', status: 200,
      request: requestPacket('/unchecked'), body: 'unchecked-body', hashes: false, extra: { integrityValid: true } }))
    const rows = workbenchQuery({}, store, { kind: 'traffic.list', context: { rootId }, page: { limit: 100 } }).data
    const byId = Object.fromEntries(rows.map(row => [row.id, row]))
    assert.equal(byId['partial-200'].statusState, 'recorded')
    assert.equal(byId['partial-200'].statusCode, 200)
    assert.equal(byId['partial-200'].receiptCheck, 'passed')
    assert.equal(byId['partial-200'].capturedBytes, 16)
    assert.equal(byId['partial-200'].responseBytes, 48)
    assert.equal(byId['partial-200'].partialResponse, true)
    assert.equal(byId['partial-200'].requestVersionState, 'unchecked')
    assert.equal(byId['passed-404'].receiptCheck, 'passed')
    assert.equal(byId['passed-404'].partialResponse, false)
    assert.equal(byId['missing-200'].receiptCheck, 'missing')
    assert.equal(byId['missing-200'].integrityValid, false)
    assert.equal(byId['unchecked-200'].receiptCheck, 'unchecked')
    assert.equal(byId['unchecked-200'].integrityValid, false, '自报 integrityValid 不能替代实际摘要检查')
    for (const id of ['partial-200', 'passed-404', 'missing-200', 'unchecked-200']) {
      const detail = executionDetail(store, rootId, id)
      for (const field of projectionFields) assert.equal(detail[field], byId[id][field], id + '.' + field)
    }
    assert.equal(executionDetail(store, rootId, 'partial-200').previewLimit, 8192)
  } finally { store.db.close() }
})

await test('版本态与字节校验分列，历史回执和当前失败回执仍可区分', () => {
  const store = openStore(':memory:')
  try {
    const rootId = 'receipt-version-root'
    const origin = 'https://example.com'
    startTaskPolicy(store, rootId, { mode: 'regular', target: origin, budget: { workers: 0 } })
    const requestOne = {
      id: 'request-versioned', revision: 'r1', endpoint: origin + '/api', authContext: 'anonymous',
      valid: true, request: requestPacket('/api?version=1'), response: 'HTTP/1.1 200 OK\r\n\r\nok',
    }
    let context = saveTaskContext(store, rootId, {
      assets: [{ id: 'asset-versioned', url: origin, inScope: true, reachable: true }],
      requests: [requestOne], checks: [], methods: [],
    })
    const wireOne = context.requests.find(row => row.id === requestOne.id && row.revision === 'r1').request
    const basisOne = sha256(JSON.stringify([requestOne.id, 'r1', requestOne.endpoint, requestOne.authContext, wireOne]))
    insertReceipt(store, rootId, receiptFixture({ id: 'historical-passed', status: 200,
      request: wireOne, requestId: requestOne.id, requestRevision: 'r1', requestBasis: basisOne,
      body: 'H'.repeat(9000), capturedBytes: 9000, responseBytes: 9000 }))
    const requestTwo = {
      id: 'request-versioned', revision: 'r2', endpoint: origin + '/api', authContext: 'anonymous',
      valid: false, request: requestPacket('/api?version=2'),
    }
    context = saveTaskContext(store, rootId, {
      assets: [{ id: 'asset-versioned', url: origin, inScope: true, reachable: true }],
      requests: [requestTwo], checks: [], methods: [],
    })
    const current = context.requests.find(row => row.id === requestTwo.id && row.revision === 'r2')
    const basisTwo = sha256(JSON.stringify([current.id, current.revision, current.endpoint, current.authContext, current.request]))
    const failed = receiptFixture({ id: 'current-failed', status: 200, request: current.request,
      requestId: current.id, requestRevision: current.revision, requestBasis: basisTwo, body: 'current-body' })
    failed.responseSha256 = sha256('different-saved-bytes')
    insertReceipt(store, rootId, failed)
    const rows = workbenchQuery({}, store, { kind: 'traffic.list', context: { rootId }, page: { limit: 100 } }).data
    const historical = rows.find(row => row.id === 'historical-passed')
    const currentFailed = rows.find(row => row.id === 'current-failed')
    assert.equal(historical.receiptCheck, 'passed')
    assert.equal(historical.requestVersionState, 'historical')
    assert.equal(historical.previewTruncated, null, 'list must not decode the body to compute preview state')
    assert.equal(currentFailed.receiptCheck, 'failed')
    assert.equal(currentFailed.requestVersionState, 'current')
    const historicalDetail = executionDetail(store, rootId, 'historical-passed')
    assert.equal(historicalDetail.receiptCheck, 'passed')
    assert.equal(historicalDetail.requestVersionState, 'historical')
    assert.equal(historicalDetail.previewTruncated, true)
    assert.equal(historicalDetail.responseBody.length, 8192)
    assert.equal(historicalDetail.previewLimit, 8192)
    const failedDetail = executionDetail(store, rootId, 'current-failed')
    assert.equal(failedDetail.receiptCheck, 'failed')
    assert.equal(failedDetail.requestVersionState, 'current')
    assert.match(failedDetail.receiptCheckReason, /integrity validation/)
  } finally { store.db.close() }
})

await test('无响应、未记录状态与已知零字节分别投影', () => {
  const store = openStore(':memory:')
  try {
    const rootId = 'receipt-status-root'
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://example.com', budget: { workers: 0 } })
    insertReceipt(store, rootId, receiptFixture({ id: 'no-response', status: null, outcome: 'timeout',
      request: requestPacket('/timeout'), responseHead: '' }))
    insertReceipt(store, rootId, receiptFixture({ id: 'unrecorded-status', status: null, outcome: '',
      request: requestPacket('/unrecorded'), responseHead: '' }))
    insertReceipt(store, rootId, receiptFixture({ id: 'zero-byte', status: 204,
      request: requestPacket('/zero'), body: '', capturedBytes: 0, responseBytes: 0 }))
    const rows = workbenchQuery({}, store, { kind: 'traffic.list', context: { rootId }, page: { limit: 100 } }).data
    const byId = Object.fromEntries(rows.map(row => [row.id, row]))
    assert.equal(byId['no-response'].status, null)
    assert.equal(byId['no-response'].statusState, 'no-response')
    assert.equal(byId['no-response'].statusValue, 'no-response')
    assert.equal(byId['no-response'].receiptCheck, 'unchecked')
    assert.equal(byId['unrecorded-status'].statusState, 'unrecorded')
    assert.equal(byId['unrecorded-status'].statusValue, 'unrecorded')
    assert.equal(byId['zero-byte'].receiptCheck, 'passed')
    assert.equal(byId['zero-byte'].capturedBytes, 0)
    assert.equal(byId['zero-byte'].responseBytes, 0)
    assert.equal(byId['zero-byte'].partialResponse, false)
    for (const id of ['no-response', 'unrecorded-status', 'zero-byte']) {
      const detail = executionDetail(store, rootId, id)
      for (const field of projectionFields) assert.equal(detail[field], byId[id][field], id + '.' + field)
    }
  } finally { store.db.close() }
})

await test('缺值不冒充零字节，字符串状态码在列表、详情和原件入口同判失败', () => {
  const store = openStore(':memory:')
  try {
    const rootId = 'receipt-strict-facts-root'
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://example.com', budget: { workers: 0 } })
    insertReceipt(store, rootId, receiptFixture({ id: 'missing-body-count', status: 200, hasBody: false,
      request: requestPacket('/missing-body-count'), capturedBytes: null, responseBytes: 48 }))
    insertReceipt(store, rootId, receiptFixture({ id: 'both-counts-null', status: 200,
      request: requestPacket('/both-null'), body: 'known-body', capturedBytes: null, responseBytes: null }))
    insertReceipt(store, rootId, receiptFixture({ id: 'string-status-200', status: '200',
      request: requestPacket('/string-status'), body: 'known-valid-body' }))
    insertReceipt(store, rootId, receiptFixture({ id: 'boolean-bytes', status: 200,
      request: requestPacket('/boolean-bytes'), body: 'known-body', capturedBytes: true, responseBytes: 48 }))
    insertReceipt(store, rootId, receiptFixture({ id: 'known-zero', status: 204,
      request: requestPacket('/zero'), body: '', capturedBytes: 0, responseBytes: 0 }))

    const rows = workbenchQuery({}, store, {
      kind: 'traffic.list', context: { rootId }, page: { limit: 100 },
    }).data
    const byId = Object.fromEntries(rows.map(row => [row.id, row]))
    assert.equal(byId['missing-body-count'].capturedBytes, null)
    assert.equal(byId['missing-body-count'].responseBytes, 48)
    assert.equal(byId['missing-body-count'].partialResponse, false)
    assert.equal(byId['missing-body-count'].receiptCheck, 'missing')
    assert.equal(byId['both-counts-null'].capturedBytes, null)
    assert.equal(byId['both-counts-null'].responseBytes, null)
    assert.equal(byId['both-counts-null'].partialResponse, false)
    assert.equal(byId['both-counts-null'].receiptCheck, 'failed')
    assert.equal(byId['string-status-200'].statusCode, 200)
    assert.equal(byId['string-status-200'].receiptCheck, 'failed')
    assert.equal(byId['string-status-200'].integrityValid, false)
    assert.equal(byId['boolean-bytes'].capturedBytes, null)
    assert.equal(byId['boolean-bytes'].responseBytes, 48)
    assert.equal(byId['boolean-bytes'].partialResponse, false)
    assert.equal(byId['known-zero'].capturedBytes, 0)
    assert.equal(byId['known-zero'].responseBytes, 0)
    assert.equal(byId['known-zero'].partialResponse, false)

    for (const id of ['missing-body-count', 'both-counts-null', 'string-status-200', 'boolean-bytes', 'known-zero']) {
      const detail = executionDetail(store, rootId, id)
      const original = readExecutionReceipt(store, rootId, id)
      assert.equal(detail.capturedBytes, byId[id].capturedBytes, id + '.capturedBytes')
      assert.equal(detail.responseBytes, byId[id].responseBytes, id + '.responseBytes')
      assert.equal(detail.partialResponse, false, id + '.partialResponse')
      assert.equal(detail.receiptCheck, byId[id].receiptCheck, id + '.receiptCheck')
      assert.equal(detail.integrityValid, original.integrityValid, id + '.integrityValid')
      assert.equal(original.receiptCheck, detail.receiptCheck, id + '.originalReceiptCheck')
    }
    assert.equal(readExecutionReceipt(store, rootId, 'string-status-200').integrityValid, false)
    assert.match(executionDetail(store, rootId, 'string-status-200').receiptCheckReason,
      /status differs from saved response head/)
  } finally { store.db.close() }
})

await test('index metadata migration rebuilds legacy boolean byte projections', () => {
  const dir = mkdtempSync(join(tmpdir(), 'saker-index-migrate-'))
  const dbPath = join(dir, 'results.db')
  let first = null
  let second = null
  try {
    first = openStore(dbPath)
    const rootId = 'index-migration-root'
    startTaskPolicy(first, rootId, { mode: 'regular', target: 'https://example.com', budget: { workers: 0 } })
    insertReceipt(first, rootId, receiptFixture({ id: 'legacy-boolean-bytes', status: 200,
      request: requestPacket('/legacy-boolean'), body: 'known-body', capturedBytes: true, responseBytes: 48 }))
    first.db.prepare('UPDATE execution_receipt_index SET captured_bytes=1 WHERE session_id=? AND id=?')
      .run(rootId, 'legacy-boolean-bytes')
    first.db.prepare("DELETE FROM execution_receipt_index_meta WHERE key='version'").run()
    first.db.close()
    first = null

    second = openStore(dbPath)
    assert.equal(second.receiptIndexMigration.rebuilt, true)
    const indexed = second.db.prepare('SELECT captured_bytes,response_bytes FROM execution_receipt_index WHERE session_id=? AND id=?')
      .get(rootId, 'legacy-boolean-bytes')
    assert.equal(indexed.captured_bytes, null)
    assert.equal(indexed.response_bytes, 48)
    const rows = workbenchQuery({}, second, { kind: 'traffic.list', context: { rootId }, page: { limit: 100 } }).data
    const row = rows.find(item => item.id === 'legacy-boolean-bytes')
    assert.equal(row.capturedBytes, null)
    assert.equal(row.partialResponse, false)
  } finally {
    try { first?.db.close() } catch {}
    try { second?.db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('index keeps integral real bytes and rejects integers above the safe range', () => {
  const store = openStore(':memory:')
  try {
    const rootId = 'receipt-index-number-root'
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://example.com', budget: { workers: 0 } })
    insertReceipt(store, rootId, receiptFixture({ id: 'real-integral-bytes', status: 200,
      request: requestPacket('/real-integral'), body: 'twelve-bytes', capturedBytes: true, responseBytes: 12 }))
    insertReceipt(store, rootId, receiptFixture({ id: 'unsafe-integer-bytes', status: 200,
      request: requestPacket('/unsafe-integer'), body: 'known-body', capturedBytes: true, responseBytes: 48 }))
    const updateRaw = (id, from, to) => {
      const row = store.db.prepare('SELECT record FROM execution_receipts WHERE session_id=? AND id=?').get(rootId, id)
      assert.ok(row && row.record.includes(from), 'fixture contains the raw JSON token')
      store.db.prepare('UPDATE execution_receipts SET record=? WHERE session_id=? AND id=?')
        .run(row.record.replace(from, to), rootId, id)
    }
    updateRaw('real-integral-bytes', '"capturedBytes":true', '"capturedBytes":12.0')
    updateRaw('unsafe-integer-bytes', '"capturedBytes":true', '"capturedBytes":9007199254740993')
    const indexed = Object.fromEntries(store.db.prepare(
      'SELECT id,captured_bytes,response_bytes FROM execution_receipt_index WHERE session_id=?').all(rootId)
      .map(row => [row.id, row]))
    assert.equal(indexed['real-integral-bytes'].captured_bytes, 12)
    assert.equal(indexed['real-integral-bytes'].response_bytes, 12)
    assert.equal(indexed['unsafe-integer-bytes'].captured_bytes, null)
    assert.equal(indexed['unsafe-integer-bytes'].response_bytes, 48)
    const rows = workbenchQuery({}, store, { kind: 'traffic.list', context: { rootId }, page: { limit: 100 } }).data
    const byId = Object.fromEntries(rows.map(row => [row.id, row]))
    assert.equal(byId['real-integral-bytes'].capturedBytes, 12)
    assert.equal(byId['real-integral-bytes'].responseBytes, 12)
    assert.equal(byId['unsafe-integer-bytes'].capturedBytes, null)
    assert.equal(byId['unsafe-integer-bytes'].partialResponse, false)
    const detail = executionDetail(store, rootId, 'real-integral-bytes')
    assert.equal(detail.capturedBytes, 12)
    assert.equal(detail.responseBytes, 12)
  } finally { store.db.close() }
})

await test('saved PNG material returns a local image preview with its real digest', () => {
  const store = openStore(':memory:')
  const dir = mkdtempSync(join(tmpdir(), 'saker-image-'))
  try {
    const file = join(dir, 'evidence.png')
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    writeFileSync(file, bytes)
    startTaskPolicy(store, 'image-root', { mode: 'regular', target: 'https://image.example', budget: { workers: 0 } })
    store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)').run(
      'image-root', 'image-1', 'local:evidence.png', createHash('sha256').update(bytes).digest('hex'),
      JSON.stringify({ id: 'image-1', name: 'evidence.png', file, digest: createHash('sha256').update(bytes).digest('hex') }))
    const detail = materialsDetail(store, 'image-root', { kind: 'file', id: 'image-1' })
    assert.equal(detail.kind, 'image')
    assert.equal(detail.mimeType, 'image/png')
    assert.equal(detail.previewAvailable, true)
    assert.equal(Buffer.from(detail.base64, 'base64').equals(bytes), true)
    assert.equal(detail.integrityValid, true)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('资产范围、可达性和请求确认状态保留真、假与未记录', () => {
  const store = openStore(':memory:')
  try {
    const rootId = 'asset-semantics-root'
    const origin = 'https://asset-semantics.test'
    startTaskPolicy(store, rootId, { mode: 'regular', target: origin, budget: { workers: 0 } })
    saveTaskContext(store, rootId, {
      assets: [
        { id: 'asset-in', url: origin + '/in', inScope: true, reachable: true },
        { id: 'asset-out', url: 'https://outside.test', inScope: false, reachable: true },
        { id: 'asset-down', url: origin + '/down', inScope: true, reachable: false },
      ],
      requests: [
        { id: 'request-confirmed', revision: 'r1', endpoint: origin + '/api/confirmed', authContext: 'anonymous',
          valid: true, request: requestPacket('/api/confirmed'), response: 'HTTP/1.1 200 OK\r\n\r\nok' },
        { id: 'request-unconfirmed', revision: 'r1', endpoint: origin + '/api/unconfirmed', authContext: 'anonymous',
          valid: false, request: requestPacket('/api/unconfirmed') },
        { id: 'request-unknown', revision: 'r1', endpoint: origin + '/api/unknown', authContext: 'anonymous',
          request: requestPacket('/api/unknown') },
      ],
      checks: [], methods: [],
    })
    const rows = workbenchQuery({}, store, { kind: 'assets.list', context: { rootId }, page: { limit: 100 } }).data
    const byId = Object.fromEntries(rows.map(row => [row.id, row]))
    assert.equal(byId['asset-in'].scopeState, 'in')
    assert.equal(byId['asset-in'].reachable, true)
    assert.equal(byId['asset-out'].scopeState, 'out')
    assert.equal(byId['asset-out'].inScope, false)
    assert.equal(byId['asset-out'].reachable, true, '范围外与可达性必须分列')
    assert.equal(byId['asset-down'].reachable, false)
    assert.equal(byId['request-confirmed'].confirmationState, 'confirmed')
    assert.equal(byId['request-confirmed'].valid, true)
    assert.equal(byId['request-unconfirmed'].confirmationState, 'unconfirmed')
    assert.equal(byId['request-unconfirmed'].valid, false)
    assert.equal(byId['request-unknown'].confirmationState, 'unknown')
    assert.equal(byId['request-unknown'].valid, false, '旧布尔字段保持兼容，新字段保留未记录')

    const legacyRoot = 'legacy-asset-root'
    startTaskPolicy(store, legacyRoot, { mode: 'regular', target: 'https://legacy-asset.test', budget: { workers: 0 } })
    store.db.prepare('INSERT INTO task_context(session_id,record,updated_at) VALUES(?,?,?)').run(legacyRoot,
      JSON.stringify({
        assets: [{ id: 'legacy-asset', url: 'https://legacy-asset.test' }],
        requests: [{ id: 'legacy-request', revision: 'r1', endpoint: 'https://legacy-asset.test/api', authContext: 'anonymous' }],
        checks: [], methods: [], maxSupplementAttempts: 2,
      }), new Date().toISOString())
    const currentRows = workbenchQuery({}, store, { kind: 'assets.list',
      context: { scope: 'current' }, page: { limit: 100 } }).data
    assert.equal(currentRows.some(row => row.id === 'legacy-asset'), false,
      'unattributed legacy objects stay out of current')
    const globalRows = workbenchQuery({}, store, { kind: 'assets.list',
      context: { scope: 'all' }, page: { limit: 100 } }).data
    const legacyAsset = globalRows.find(row => row.kind === 'asset' && row.id === 'legacy-asset')
    const legacyRequest = globalRows.find(row => row.kind === 'request' && row.id === 'legacy-request')
    assert.ok(legacyAsset)
    assert.ok(legacyRequest)
    assert.equal(legacyAsset.scopeState, 'unknown')
    assert.equal(legacyAsset.inScope, false, '旧布尔字段保持兼容，scopeState 保留未记录')
    assert.equal(legacyAsset.reachable, null)
    assert.equal(legacyRequest.confirmationState, 'unknown')
    assert.equal(legacyRequest.valid, false, '旧布尔字段保持兼容，confirmationState 保留未记录')
  } finally { store.db.close() }
})

console.log(failed ? `\n${failed} failed` : '\nall execution detail tests passed')
process.exit(failed ? 1 : 0)
