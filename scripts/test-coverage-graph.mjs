import assert from 'node:assert/strict'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import { archiveTaskRound, startTaskPolicy, updateTaskProgress } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js'
import { workbenchQuery } from '../plugins/dsh-redteam-results/lib/workbench.js'

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

await test('资产覆盖图连接资产→请求→检查，并给出真实分母/未测/受阻', () => {
  const store = openStore(':memory:')
  try {
    const rootId = 'coverage-root'
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://example.com', budget: { workers: 0 } })
    saveTaskContext(store, rootId, {
      assets: [{ id: 'asset-1', url: 'https://example.com', inScope: true, reachable: true }],
      requests: [{ id: 'request-1', endpoint: 'https://example.com/login', method: 'GET',
        authContext: 'account-a', valid: false, revision: 'r1' }],
      checks: [], methods: [],
    })
    store.db.prepare('INSERT INTO checked_items(session_id,context_key,record,updated_at) VALUES(?,?,?,?)').run(
      rootId, 'coverage-1',
      JSON.stringify({ id: 'check-1', entryId: 'login-check', asset: 'https://example.com',
        check: '登录页检查', endpoint: 'https://example.com/login', authContext: 'account-a', status: 'not-hit' }),
      new Date().toISOString(),
    )
    const cover = workbenchQuery({}, store, { kind: 'assets.coverage', context: { rootId } }).data[0]
    assert.ok(cover.nodes.some(node => node.kind === 'asset' && node.id === 'asset-1'))
    assert.ok(cover.nodes.some(node => node.kind === 'endpoint' && node.id === 'request-1'))
    assert.ok(cover.nodes.some(node => node.kind === 'check'))
    const endpoint = cover.nodes.find(node => node.id === 'request-1')
    const check = cover.nodes.find(node => node.kind === 'check')
    assert.equal(endpoint.title, 'GET /login')
    assert.match(endpoint.subtitle, /example\.com.*身份 account-a/)
    assert.equal(check.title, '登录页检查')
    assert.match(check.subtitle, /身份 account-a.*已测未命中.*check-1/)
    assert.ok(cover.edges.some(edge => edge.from === 'asset-1' && edge.to === 'request-1' && edge.kind === 'exposes'))
    assert.ok(cover.edges.some(edge => edge.from === 'request-1' && edge.kind === 'tested-by'))
    assert.equal(cover.knownDenominator, 1)
    assert.equal(cover.checkDimensions.notHit, 1)
    assert.equal(cover.checkDimensions.notTested, 0)
  } finally { store.db.close() }
})

await test('无资产表时覆盖图用真实回执推导 host→endpoint', () => {
  const store = openStore(':memory:')
  try {
    const rootId = 'coverage-receipt-root'
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://example.com', budget: { workers: 0 } })
    store.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)').run(
      rootId, 'receipt-1',
      JSON.stringify({ request: 'GET https://example.com/ HTTP/1.1', status: 200, completedAt: '2026-11-14T00:00:00.000Z', outcome: 'response' }),
    )
    const cover = workbenchQuery({}, store, { kind: 'assets.coverage', context: { rootId } }).data[0]
    assert.ok(cover.nodes.some(node => node.kind === 'asset' && node.title === 'example.com'))
    assert.ok(cover.nodes.some(node => node.kind === 'endpoint'))
    assert.ok(cover.edges.some(edge => edge.kind === 'exposes'))
  } finally { store.db.close() }
})

await test('资产图从已存地址进入，未归档的不同来源保持独立', () => {
  const store = openStore(':memory:')
  try {
    for (const id of ['record-a', 'record-b', 'empty-session', 'receipt-only']) {
      startTaskPolicy(store, id, { mode: 'regular', target: 'https://example.test', budget: { workers: 0 } })
    }
    for (const id of ['record-a', 'record-b']) {
      saveTaskContext(store, id, {
        assets: [{ id: 'asset-1', url: 'https://example.test', inScope: true }],
        requests: [{ id: 'saved-request', revision: 'r1', authContext: 'anonymous', endpoint: 'https://example.test/' + id,
          request: 'GET /' + id + ' HTTP/1.1\r\nHost: example.test\r\n\r\n' }],
      })
    }
    store.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)').run(
      'receipt-only', 'stored-receipt', JSON.stringify({ request: 'GET /saved HTTP/1.1\r\n',
        endpoint: 'https://receipt.test/saved', status: 200 }),
    )
    const view = (filter = {}, context = {}) => workbenchQuery({}, store, { kind: 'assets.map', context, filter })
    const all = view()
    assert.equal(all.page.total, 3)
    assert.equal(new Set(all.data.assets.map(asset => asset.id)).size, 3)
    assert.ok(all.data.assets.every(asset => asset.host.endsWith('.test')))
    assert.equal(view({ text: 'empty-session' }).page.total, 0)
    const exact = view({ text: '/record-b' })
    assert.equal(exact.page.total, 1)
    const request = exact.data.graph.nodes.find(node => node.kind === 'endpoint')
    assert.equal(request.title, 'GET /record-b')
    assert.deepEqual(request.sourceRefs.map(ref => ref.rootId), ['record-b'])
    assert.equal(exact.data.graph.edges.length, 1)
    const saved = view({ text: 'receipt.test' })
    assert.ok(saved.data.graph.nodes.some(node => node.sourceRefs.some(ref => ref.id === 'stored-receipt'
      && ref.kind === 'receipt' && ref.rootId === 'receipt-only')))
    const scoped = view({}, { rootId: 'record-a' })
    assert.equal(scoped.page.total, 1)
    assert.ok(scoped.data.graph.nodes.every(node => node.sourceRefs.every(ref => ref.rootId === 'record-a')))
  } finally { store.db.close() }
})

await test('同网址复用任务时，资产图保留历史环境，未归属回执单独展示', () => {
  const store = openStore(':memory:')
  try {
    const rootId = 'reused-root'
    const origin = 'https://records.test'
    const start = (environmentId, now) => startTaskPolicy(store, rootId, {
      mode: 'regular', target: origin, projectKey: 'review-project', environmentId, budget: { workers: 0 },
    }, now)
    const save = (path, revision) => saveTaskContext(store, rootId, {
      assets: [{ id: 'asset-1', url: origin, inScope: true }],
      requests: [{ id: 'request-1', revision, authContext: 'anonymous', endpoint: origin + path }],
    })
    const insert = store.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)')
    const receipt = (id, path, revision) => insert.run(rootId, id, JSON.stringify({
      endpoint: origin + path, request: 'GET ' + path + ' HTTP/1.1\r\n', status: 200,
      ...(revision ? { requestId: 'request-1', requestRevision: revision } : {}),
    }))
    const old = start('staging', 1_000)
    save('/previous', 'r1')
    receipt('old-receipt', '/previous', 'r1')
    updateTaskProgress(store, rootId, { cancelled: true })
    archiveTaskRound(store, rootId, 'desktop-user', 2_000)
    start('local', 3_000)
    save('/current', 'r2')
    receipt('new-receipt', '/current', 'r2')
    receipt('loose-receipt', '/unassigned')
    const query = (context = {}) => workbenchQuery({}, store, { kind: 'assets.map', context })
    const assets = query().data.assets
    assert.deepEqual(assets.map(row => row.environmentId).sort(), ['', 'local', 'staging'])
    const inspect = env => query({ assetKey: assets.find(row => row.environmentId === env).id }).data.graph
    const references = graph => graph.nodes.flatMap(node => node.sourceRefs)
    assert.ok(references(inspect('staging')).some(ref => ref.id === 'old-receipt' && ref.roundId === rootId + ':1000'))
    assert.ok(references(inspect('local')).some(ref => ref.id === 'new-receipt' && !ref.roundId))
    assert.ok(references(inspect('')).some(ref => ref.id === 'loose-receipt' && !ref.roundId))
    assert.ok(!references(inspect('local')).some(ref => ['old-receipt', 'loose-receipt'].includes(ref.id)))
    const oldGraph = query({ rootId, roundId: rootId + ':' + old.startedAt }).data.graph
    assert.deepEqual(references(oldGraph).filter(ref => ref.kind === 'receipt').map(ref => ref.id), ['old-receipt'])
  } finally { store.db.close() }
})

await test('覆盖图只连接真实来源、身份及请求版本', () => {
  const store = openStore(':memory:')
  try {
    const rootId = 'review-scope'
    const origin = 'https://records.test'
    const endpoint = origin + '/reports'
    startTaskPolicy(store, rootId, { mode: 'regular', target: origin, budget: { workers: 0 } })
    saveTaskContext(store, rootId, {
      assets: [{ id: 'reports', url: origin + '/report' }, { id: 'main', url: origin }],
      requests: [
        { id: 'saved', revision: 'r1', endpoint, authContext: 'review-a' },
        { id: 'saved', revision: 'r2', endpoint, authContext: 'review-a' },
        { id: 'other-identity', revision: 'r3', endpoint, authContext: 'review-b' },
        { id: 'other-origin', revision: 'r1', endpoint: 'https://records.test.other/reports', authContext: 'review-a' },
      ],
    })
    const insert = store.db.prepare('INSERT INTO checked_items(session_id,context_key,record,updated_at) VALUES(?,?,?,?)')
    for (const [id, requestRevision] of [['exact-check', 'r2'], ['ambiguous-check', '']]) {
      insert.run(rootId, id, JSON.stringify({ id, endpoint, requestRevision, authContext: 'review-a', status: 'not-tested' }), new Date().toISOString())
    }
    const graph = workbenchQuery({}, store, { kind: 'assets.coverage', context: { rootId } }).data[0]
    assert.equal(new Set(graph.nodes.map(node => node.id)).size, graph.nodes.length)
    const current = graph.nodes.find(node => node.requestId === 'saved' && node.revision === 'r2')
    assert.ok(current)
    assert.deepEqual(graph.edges.filter(edge => edge.kind === 'tested-by'), [{ from: current.id, to: 'exact-check', kind: 'tested-by' }])
    assert.ok(graph.edges.some(edge => edge.from === 'main' && edge.to === current.id))
    assert.ok(!graph.edges.some(edge => edge.from === 'reports' || edge.to === 'other-origin'))
  } finally { store.db.close() }
})

await test('资产图查询随新增、状态修订、撤回更新并保持同类引用唯一', () => {
  const store = openStore(':memory:')
  try {
    const rootId = 'asset-map-update'
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://a.test', budget: { workers: 0 } })
    const save = second => saveTaskContext(store, rootId, {
      assets: [{ id: 'a', url: 'https://a.test', inScope: true }, ...(second ? [{ id: 'b', url: 'https://b.test', inScope: true }] : [])],
      requests: second ? [{ id: 'rb', revision: 'r1', endpoint: 'https://b.test/x', authContext: 'anonymous', valid: false }] : [],
      checks: [], methods: [],
    })
    const query = () => workbenchQuery({}, store, { kind: 'assets.map', context: { rootId } })
    save(false)
    const initial = query()
    assert.equal(initial.summary.assets, 1)
    assert.equal(initial.data.assets[0].origin, 'https://a.test')
    assert.equal(initial.data.graph.nodes[0].sourceRefs[0].id, 'a')
    save(true)
    const added = query()
    assert.equal(added.summary.assets, 2)
    assert.ok(added.data.assets.some(row => row.origin === 'https://b.test'))
    const bNode = added.data.graph.nodes.find(node => node.kind === 'endpoint')
    assert.equal(bNode.state, 'recorded')
    assert.deepEqual(bNode.sourceRefs.map(ref => [ref.kind, ref.id, ref.revision]), [['request', 'rb', 'r1']])
    const beforeRevision = added.data.graph.nodes.length
    store.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)').run(
      rootId, 'rb-receipt', JSON.stringify({ requestId: 'rb', requestRevision: 'r1',
        request: 'GET https://b.test/x HTTP/1.1', status: 500, completedAt: '2026-12-16T00:00:00.000Z', outcome: 'response' }),
    )
    const revised = query()
    assert.equal(revised.data.graph.nodes.length, beforeRevision, 'same-count revision keeps node count stable')
    const revisedEndpoint = revised.data.graph.nodes.find(node => node.kind === 'endpoint')
    assert.equal(revisedEndpoint.state, 'HTTP 500')
    assert.equal(revisedEndpoint.sourceRefs.filter(ref => ref.kind === 'receipt').length, 1)
    save(true)
    const repeated = query()
    assert.equal(repeated.data.graph.nodes.find(node => node.kind === 'asset').sourceCount, 1,
      'repeated identical source snapshots do not duplicate asset counts')
    assert.equal(repeated.data.graph.nodes.find(node => node.kind === 'endpoint').sourceRefs.filter(ref => ref.id === 'rb').length, 1)
    save(false)
    const withdrawn = query()
    assert.equal(withdrawn.summary.assets, 1)
    assert.ok(!withdrawn.data.assets.some(row => row.origin === 'https://b.test'))
    assert.ok(!withdrawn.data.graph.nodes.some(node => node.sourceRefs.some(ref => ref.id === 'rb')))
  } finally { store.db.close() }
})

console.log(failed ? `\n${failed} failed` : '\nall coverage graph tests passed')
process.exit(failed ? 1 : 0)
