import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { openStore, registerFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js'
import { startTaskPolicy, updateTaskProgress, archiveTaskRound } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { workbenchQuery, workbenchCommand } from '../plugins/dsh-redteam-results/lib/workbench.js'
import { managedFileReferencedByAnyRound, recyclePurgeFiles } from '../plugins/dsh-redteam-results/lib/purge-files.js'
import { testTempRoot } from './lib/test-temp-root.mjs'

const store = openStore(':memory:')
const now = Date.now()
let registry = [
  { id: 'ws-a', path: 'C:/work/a', title: '项目 A', sessionIds: ['host-a1', 'host-a2'] },
  { id: 'ws-b', path: 'C:/work/b', title: '项目 B', sessionIds: ['host-b'] },
]
const hostSessions = new Map([
  ['host-a1', { workspaceId: 'ws-a', cwd: 'C:/work/a' }],
  ['host-a2', { workspaceId: 'ws-a', cwd: 'C:/work/a' }],
  ['host-b', { workspaceId: 'ws-b', cwd: 'C:/work/b' }],
])
let archivedHostIds = []
const ctx = {
  workspaceRegistry: {
    list: () => registry,
    get: id => registry.find(item => item.id === id) || null,
    get archivedSessionIds() { return archivedHostIds },
  },
  sessions: { get: id => hostSessions.get(id) || null },
  agents: { get: () => null },
}

let failed = 0
const test = async (name, fn) => {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) }
}

function seedRound(rootId, hostSessionId, projectKey, environmentId, config) {
  startTaskPolicy(store, rootId, {
    mode: 'regular',
    target: 'https://same.example',
    targetId: 'same-app',
    projectKey,
    environmentId,
    hostSessionId,
    question: rootId + ' fixture',
    budget: { toolCalls: 30, modelCalls: 10, workers: 1 },
  }, now + Number(config.offset || 0))
  saveTaskContext(store, rootId, {
    assets: Array.from({ length: config.assets }, (_, index) => ({
      id: rootId + '-asset-' + index, url: 'https://same.example/' + rootId + '/' + index,
      inScope: true, reachable: true,
    })),
    requests: Array.from({ length: config.http }, (_, index) => ({
      id: rootId + '-req-' + index, revision: 'r1',
      endpoint: 'https://same.example/' + rootId + '/api/' + index, authContext: 'fixture', kind: 'api',
    })),
    checks: [], methods: [],
  })
  for (let index = 0; index < config.findings; index += 1) {
    registerFinding(store, rootId, 'pentest', {
      title: rootId + ' finding ' + index, severity: index ? 'medium' : 'high',
      summary: 'fixture', target: 'https://same.example/' + rootId, status: 'pending',
    })
  }
  for (let index = 0; index < config.http; index += 1) {
    store.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)').run(
      rootId, rootId + '-receipt-' + index,
      JSON.stringify({ requestId: rootId + '-req-' + index, requestRevision: 'r1',
        request: 'GET https://same.example/' + rootId + '/api/' + index + ' HTTP/1.1',
        status: 200, completedAt: new Date(now + 1000 + index).toISOString(), outcome: 'response',
        integrityValid: true }),
    )
  }
  for (let index = 0; index < Number(config.materials || 0); index += 1) {
    store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)').run(
      rootId, rootId + '-material-' + index, 'local:' + rootId, rootId + '-digest-' + index,
      JSON.stringify({ id: rootId + '-material-' + index, name: rootId + '.har', bytes: 128,
        summary: { format: 'har' } }),
    )
  }
}

function counts(query) {
  const value = workbenchQuery(ctx, store, query)
  return {
    roots: value.data.roots,
    pending: value.data.pending,
    assets: value.data.activityCounts.assets,
    http: value.data.activityCounts.http.total,
  }
}

try {
  seedRound('root-a1', 'host-a1', 'project-a', 'staging', { findings: 2, assets: 1, http: 3, materials: 1 })
  seedRound('root-a2', 'host-a2', 'project-a', 'prod', { findings: 1, assets: 1, http: 2, offset: 10 })
  seedRound('root-b', 'host-b', 'project-b', 'prod', { findings: 1, assets: 1, http: 2, offset: 20 })

  await test('workspace sync gives A and B the documented current totals', () => {
    assert.deepEqual(counts({ kind: 'dashboard.summary' }), { roots: 3, pending: 4, assets: 3, http: 7 })
    assert.deepEqual(counts({ kind: 'dashboard.summary', context: { scope: 'archived' } }),
      { roots: 0, pending: 0, assets: 0, http: 0 })
    const status = workbenchQuery(ctx, store, { kind: 'workspaces.status' })
    assert.equal(status.data.available, true)
    assert.equal(status.data.bindings.find(row => row.project_key === 'project-a').registration_state, 'registered')
  })

  await test('removing workspace A hides its rounds without deleting them', () => {
    registry = registry.filter(item => item.id !== 'ws-a')
    assert.deepEqual(counts({ kind: 'dashboard.summary' }), { roots: 1, pending: 1, assets: 1, http: 2 })
    assert.deepEqual(counts({ kind: 'dashboard.summary', context: { scope: 'archived' } }),
      { roots: 2, pending: 3, assets: 2, http: 5 })
    const roots = workbenchQuery(ctx, store, { kind: 'roots.list', context: { scope: 'current' } })
    assert.deepEqual(roots.data.map(row => row.rootId), ['root-b'])
    const archived = workbenchQuery(ctx, store, { kind: 'roots.list', context: { scope: 'archived' }, filter: { history: 'all' } })
    assert.deepEqual(new Set(archived.data.map(row => row.rootId)), new Set(['root-a1', 'root-a2']))
    const findings = workbenchQuery(ctx, store, { kind: 'findings.list', context: { scope: 'current' }, page: { limit: 100 } })
    assert.equal(findings.data.length, 1)
    const archivedFindings = workbenchQuery(ctx, store, { kind: 'findings.list', context: { scope: 'archived' }, page: { limit: 100 } })
    assert.equal(archivedFindings.data.length, 3)
    const traffic = workbenchQuery(ctx, store, { kind: 'traffic.list', context: { scope: 'current' }, page: { limit: 100 } })
    assert.equal(traffic.data.length, 2)
    const archivedTraffic = workbenchQuery(ctx, store, { kind: 'traffic.list', context: { scope: 'archived' }, page: { limit: 100 } })
    assert.equal(archivedTraffic.data.length, 5)
  })

  await test('re-registering workspace A restores current totals and manual rebind works', async () => {
    registry = [
      { id: 'ws-a-new', path: 'C:/work/a', title: '项目 A', sessionIds: ['host-a1', 'host-a2'] },
      ...registry,
    ]
    const rebound = await workbenchCommand(ctx, store, { kind: 'workspace.rebind', commandId: 'cmd-rebind-a',
      context: {}, payload: { projectKey: 'project-a', workspaceId: 'ws-a-new' } })
    assert.equal(rebound.result.workspaceId, 'ws-a-new')
    assert.deepEqual(counts({ kind: 'dashboard.summary' }), { roots: 3, pending: 4, assets: 3, http: 7 })
  })

  updateTaskProgress(store, 'root-a1', { cancelled: true })
  updateTaskProgress(store, 'root-a2', { cancelled: true })
  updateTaskProgress(store, 'root-b', { cancelled: true })

  await test('dsh archive uses the host session id and preserves results until restore', () => {
    archivedHostIds = ['host-a1']
    try {
      assert.deepEqual(counts({ kind: 'dashboard.summary' }), { roots: 2, pending: 2, assets: 2, http: 4 })
      assert.deepEqual(counts({ kind: 'dashboard.summary', context: { scope: 'archived' } }),
        { roots: 1, pending: 2, assets: 1, http: 3 })
      const archived = workbenchQuery(ctx, store, { kind: 'manage.list', filter: { state: 'archived' } }).data
      assert.equal(archived.length, 1)
      assert.equal(archived[0].rootId, 'root-a1')
      assert.equal(archived[0].hostSessionArchived, true)
      assert.equal(archived[0].canRestore, false)
    } finally {
      archivedHostIds = []
    }
    assert.deepEqual(counts({ kind: 'dashboard.summary' }), { roots: 3, pending: 4, assets: 3, http: 7 })
  })

  await test('filter-wide selection covers other pages and honors explicit exclusions', () => {
    const filter = { state: 'current', text: ' PROJECT-A ' }
    const page = workbenchQuery(ctx, store, { kind: 'manage.list', filter, page: { limit: 1 } })
    assert.equal(page.page.total, 2)
    const excludedRound = page.data[0].roundId
    const preview = workbenchQuery(ctx, store, { kind: 'manage.preview',
      context: { action: 'purge', filter, filterAll: true, excludedRounds: [excludedRound] } })
    assert.equal(preview.data.impact.rounds, 1)
    assert.equal(preview.data.impact.objects.finding, page.data[0].rootId === 'root-a1' ? 1 : 2)
  })

  await test('manual archive, restore and preview revision', async () => {
    const list = workbenchQuery(ctx, store, { kind: 'manage.list', filter: { state: 'current' }, page: { limit: 50 } })
    assert.equal(list.data.length, 3)
    const target = list.data.find(row => row.rootId === 'root-a1')
    const preview = workbenchQuery(ctx, store, { kind: 'manage.preview',
      context: { action: 'archive', rounds: [target.roundId] } })
    assert.equal(preview.data.action, 'archive')
    assert.equal(preview.data.impact.rounds, 1)
    const result = await workbenchCommand(ctx, store, { kind: 'round.manage', commandId: 'cmd-archive-a1',
      context: {}, payload: { previewId: preview.data.previewId, revision: preview.data.revision } })
    assert.equal(result.result.action, 'archive')
    assert.deepEqual(counts({ kind: 'dashboard.summary' }), { roots: 2, pending: 2, assets: 2, http: 4 })
    assert.deepEqual(counts({ kind: 'dashboard.summary', context: { scope: 'archived' } }),
      { roots: 1, pending: 2, assets: 1, http: 3 })
    const stale = workbenchQuery(ctx, store, { kind: 'manage.preview',
      context: { action: 'restore', rounds: [target.roundId] } })
    await assert.rejects(workbenchCommand(ctx, store, { kind: 'round.manage', commandId: 'cmd-stale-a1',
      context: {}, payload: { previewId: preview.data.previewId, revision: preview.data.revision } }),
      /预览已失效|重新预览|预览已过期/)
    const restore = await workbenchCommand(ctx, store, { kind: 'round.manage', commandId: 'cmd-restore-a1',
      context: {}, payload: { previewId: stale.data.previewId, revision: stale.data.revision } })
    assert.equal(restore.result.action, 'restore')
    assert.deepEqual(counts({ kind: 'dashboard.summary' }), { roots: 3, pending: 4, assets: 3, http: 7 })
  })

  await test('permanent purge directly removes the selected current round', async () => {
    const list = workbenchQuery(ctx, store, { kind: 'manage.list', filter: { state: 'current' }, page: { limit: 50 } })
    const target = list.data.find(row => row.rootId === 'root-a1')
    const purge = workbenchQuery(ctx, store, { kind: 'manage.preview',
      context: { action: 'purge', rounds: [target.roundId] } })
    assert.equal(purge.data.impact.rounds, 1)
    const result = await workbenchCommand(ctx, store, { kind: 'round.manage', commandId: 'cmd-purge-a1',
      context: {}, payload: { previewId: purge.data.previewId, revision: purge.data.revision } })
    assert.equal(result.result.action, 'purge')
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM saker_round_objects WHERE root_id=? ').get('root-a1').n, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM task_rounds WHERE session_id=?').get('root-a1').n, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE session_id=?').get('root-a1').n, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE session_id=?').get('root-a2').n, 1)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE session_id=?').get('root-b').n, 1)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM task_policy WHERE session_id=?').get('root-a1').n, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM task_context WHERE session_id=?').get('root-a1').n, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM task_context_records WHERE session_id=?').get('root-a1').n, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM saker_round_scopes WHERE root_id=?').get('root-a1').n, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM execution_receipts WHERE session_id=?').get('root-a1').n, 0)
    const purged = workbenchQuery(ctx, store, { kind: 'manage.list', filter: { state: 'purged' }, page: { limit: 50 } })
    assert.equal(purged.data.some(row => row.rootId === 'root-a1'), true)
    const receipt = store.db.prepare('SELECT * FROM saker_purge_receipts WHERE root_id=?').get('root-a1')
    assert.ok(receipt)
    assert.equal(JSON.parse(receipt.receipt).title, 'root-a1 fixture')
  })

  await test('purge preview keeps an object shared with a retained round', async () => {
    const rootId = 'root-share'
    startTaskPolicy(store, rootId, {
      mode: 'regular', target: 'https://share.example', targetId: 'share', projectKey: 'project-share',
      hostSessionId: 'host-share', question: 'share fixture', budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
    })
    saveTaskContext(store, rootId, {
      assets: [{ id: 'share-asset', url: 'https://share.example/app', inScope: true }],
      requests: [], checks: [], methods: [],
    })
    const firstStartedAt = JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(rootId).record).startedAt
    store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)').run(
      rootId, 'shared-material', 'local:share', 'shared-digest',
      JSON.stringify({ id: 'shared-material', name: 'shared.har', bytes: 64, summary: { format: 'har' } }))
    updateTaskProgress(store, rootId, { cancelled: true })
    archiveTaskRound(store, rootId, 'desktop-user', now + 100000)
    startTaskPolicy(store, rootId, {
      mode: 'regular', target: 'https://share.example', targetId: 'share', projectKey: 'project-share',
      hostSessionId: 'host-share', question: 'share second fixture', budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
    }, now + 100001)
    store.db.prepare(`UPDATE business_materials SET digest='shared-digest',record=? WHERE session_id=? AND id=?`).run(
      JSON.stringify({ id: 'shared-material', name: 'shared.har', bytes: 64, summary: { format: 'har' } }),
      rootId, 'shared-material')
    const secondStartedAt = JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(rootId).record).startedAt
    const firstRound = rootId + ':' + firstStartedAt
    const firstPreview = workbenchQuery(ctx, store, { kind: 'manage.preview',
      context: { action: 'archive', rounds: [firstRound] } })
    await workbenchCommand(ctx, store, { kind: 'round.manage', commandId: 'cmd-share-archive',
      context: {}, payload: { previewId: firstPreview.data.previewId, revision: firstPreview.data.revision } })
    const purgePreview = workbenchQuery(ctx, store, { kind: 'manage.preview',
      context: { action: 'purge', rounds: [firstRound] } })
    assert.equal(purgePreview.data.impact.sharedObjects >= 1, true,
      'the material in the retained round must be reported as shared')
    await workbenchCommand(ctx, store, { kind: 'round.manage', commandId: 'cmd-share-purge',
      context: {}, payload: { previewId: purgePreview.data.previewId, revision: purgePreview.data.revision } })
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM saker_round_objects WHERE root_id=? AND started_at=?')
      .get(rootId, secondStartedAt).n > 0, true)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM task_policy WHERE session_id=?').get(rootId).n, 1,
      'the retained round must keep the root policy')
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM task_context WHERE session_id=?').get(rootId).n, 1,
      'the retained round must keep the root context')
  })

  await test('purge shared protection uses the same session and object id as deletion for different revisions', async () => {
    const rootId = 'root-version-share'
    startTaskPolicy(store, rootId, {
      mode: 'regular', target: 'https://version-share.example', targetId: 'version-share',
      projectKey: 'project-version-share', hostSessionId: 'host-version-share',
      question: 'version share first', budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
    }, now + 350000)
    saveTaskContext(store, rootId, { assets: [], requests: [], checks: [], methods: [] })
    const firstStartedAt = JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(rootId).record).startedAt
    updateTaskProgress(store, rootId, { cancelled: true })
    archiveTaskRound(store, rootId, 'desktop-user', now + 350001)
    startTaskPolicy(store, rootId, {
      mode: 'regular', target: 'https://version-share.example', targetId: 'version-share',
      projectKey: 'project-version-share', hostSessionId: 'host-version-share',
      question: 'version share retained', budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
    }, now + 350002)
    saveTaskContext(store, rootId, { assets: [], requests: [], checks: [], methods: [] })
    const secondStartedAt = JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(rootId).record).startedAt
    const materialRecord = JSON.stringify({ id: 'shared-version-material', name: 'shared.har', bytes: 128,
      summary: { format: 'har' } })
    store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
      .run(rootId, 'shared-version-material', 'local:version-share', 'digest-second', materialRecord)
    const insertMapping = store.db.prepare(`INSERT OR REPLACE INTO saker_round_objects(
      root_id,started_at,object_kind,owner_id,object_id,object_version,attribution,record,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?)`)
    insertMapping.run(rootId, firstStartedAt, 'material', rootId, 'shared-version-material',
      'digest-first', 'write', materialRecord, now + 350003)
    insertMapping.run(rootId, secondStartedAt, 'material', rootId, 'shared-version-material',
      'digest-second', 'write', materialRecord, now + 350004)
    const firstRound = rootId + ':' + firstStartedAt
    const preview = workbenchQuery(ctx, store, { kind: 'manage.preview',
      context: { action: 'purge', rounds: [firstRound] } })
    assert.equal(preview.data.impact.sharedObjects >= 1, true,
      'the retained round must protect the same material id even when its revision differs')
    await workbenchCommand(ctx, store, { kind: 'round.manage', commandId: 'cmd-version-share-purge',
      context: {}, payload: { previewId: preview.data.previewId, revision: preview.data.revision } })
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM business_materials WHERE session_id=? AND id=?')
      .get(rootId, 'shared-version-material').n, 1,
    'purging digest-first must not delete the main material still referenced by digest-second')
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM saker_round_objects
      WHERE root_id=? AND started_at=? AND object_kind='material' AND object_id=?`)
      .get(rootId, secondStartedAt, 'shared-version-material').n, 1)
  })

  await test('batch purge assigns one receipt and one cleanup record per round', async () => {
    const rootId = 'root-batch'
    startTaskPolicy(store, rootId, {
      mode: 'regular', target: 'https://batch.example', targetId: 'batch', projectKey: 'project-batch',
      hostSessionId: 'host-batch', question: 'batch first', budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
    }, now + 200000)
    updateTaskProgress(store, rootId, { cancelled: true })
    archiveTaskRound(store, rootId, 'desktop-user', now + 200010)
    startTaskPolicy(store, rootId, {
      mode: 'regular', target: 'https://batch.example', targetId: 'batch', projectKey: 'project-batch',
      hostSessionId: 'host-batch', question: 'batch second', budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
    }, now + 200020)
    updateTaskProgress(store, rootId, { cancelled: true })
    archiveTaskRound(store, rootId, 'desktop-user', now + 200030)
    const listed = workbenchQuery(ctx, store, { kind: 'manage.list', filter: { state: 'current' }, page: { limit: 100 } })
    const roundIds = listed.data.filter(row => row.rootId === rootId).map(row => row.roundId)
    assert.equal(roundIds.length, 2)
    const archive = workbenchQuery(ctx, store, { kind: 'manage.preview',
      context: { action: 'archive', rounds: roundIds } })
    await workbenchCommand(ctx, store, { kind: 'round.manage', commandId: 'cmd-batch-archive',
      context: {}, payload: { previewId: archive.data.previewId, revision: archive.data.revision } })
    const purge = workbenchQuery(ctx, store, { kind: 'manage.preview',
      context: { action: 'purge', rounds: roundIds } })
    const result = await workbenchCommand(ctx, store, { kind: 'round.manage', commandId: 'cmd-batch-purge',
      context: {}, payload: { previewId: purge.data.previewId, revision: purge.data.revision } })
    assert.equal(result.result.purgeIds.length, 2)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM saker_purge_receipts WHERE root_id=?').get(rootId).n, 2)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM task_rounds WHERE session_id=?').get(rootId).n, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM saker_round_scopes WHERE root_id=?').get(rootId).n, 0)
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM task_policy WHERE session_id=?').get(rootId).n, 0)
  })

  await test('purge moves only managed material copies and resumes after restart', async () => {
    const directory = fs.mkdtempSync(path.join(testTempRoot(import.meta.url), 'workspace-admin-files-'))
    const dbPath = path.join(directory, 'redteam-results', 'results.db')
    const materials = path.join(directory, 'redteam-results', 'materials', 'root-file')
    const external = path.join(directory, 'external-source.txt')
    fs.mkdirSync(materials, { recursive: true })
    const managedFile = path.join(materials, 'pasted-one.txt')
    fs.writeFileSync(managedFile, 'managed bytes')
    fs.writeFileSync(external, 'external bytes')
    let filesStore = null
    let reopened = null
    try {
      filesStore = openStore(dbPath)
      const rootId = 'root-file'
      startTaskPolicy(filesStore, rootId, {
        mode: 'regular', target: 'https://files.example', targetId: 'files', projectKey: 'project-files',
        hostSessionId: 'host-files', question: 'files fixture', budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
      }, now + 300000)
      filesStore.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)').run(
        rootId, 'managed-material', 'local:managed', 'managed-digest',
        JSON.stringify({ id: 'managed-material', name: 'pasted-one.txt', file: managedFile, bytes: 13 }))
      filesStore.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)').run(
        rootId, 'external-material', 'local:external', 'external-digest',
        JSON.stringify({ id: 'external-material', name: 'external-source.txt', file: external, bytes: 14 }))
      updateTaskProgress(filesStore, rootId, { cancelled: true })
      archiveTaskRound(filesStore, rootId, 'desktop-user', now + 300010)
      const listed = workbenchQuery(ctx, filesStore, { kind: 'manage.list', filter: { state: 'current' }, page: { limit: 100 } })
      const row = listed.data.find(item => item.rootId === rootId)
      assert.ok(row)
      const archive = workbenchQuery(ctx, filesStore, { kind: 'manage.preview',
        context: { action: 'archive', rounds: [row.roundId] } })
      await workbenchCommand(ctx, filesStore, { kind: 'round.manage', commandId: 'cmd-files-archive',
        context: {}, payload: { previewId: archive.data.previewId, revision: archive.data.revision } })
      const purge = workbenchQuery(ctx, filesStore, { kind: 'manage.preview',
        context: { action: 'purge', rounds: [row.roundId] } })
      const result = await workbenchCommand(ctx, filesStore, { kind: 'round.manage', commandId: 'cmd-files-purge',
        context: {}, payload: { previewId: purge.data.previewId, revision: purge.data.revision } })
      assert.equal(result.result.recycledFiles, 1)
      assert.equal(result.result.recycledBytes, 13)
      assert.equal(fs.existsSync(managedFile), false, 'the managed copy must leave the live material directory')
      assert.equal(fs.existsSync(external), true, 'external source files must stay in place')
      const recycled = fs.readdirSync(path.join(directory, 'redteam-results', 'materials-trash'), { recursive: true })
      assert.equal(recycled.some(item => String(item).endsWith('pasted-one.txt')), true)
      const receipt = filesStore.db.prepare('SELECT * FROM saker_purge_receipts WHERE root_id=?').get(rootId)
      assert.equal(receipt.status, 'completed')

      const resumeFile = path.join(materials, 'pasted-resume.txt')
      fs.writeFileSync(resumeFile, 'resume bytes')
      filesStore.db.prepare(`INSERT INTO saker_purge_receipts(purge_id,command_id,root_id,started_at,receipt,pending_files,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run('purge-resume-test', 'cmd-resume', rootId, now + 300000,
        JSON.stringify({ title: 'resume fixture' }),
        JSON.stringify([{ path: resumeFile, bytes: 12 }]), 'pending-files', now, now)
      filesStore.close()
      filesStore = null
      reopened = openStore(dbPath)
      assert.equal(fs.existsSync(resumeFile), false, 'opening the store must resume pending recycling')
      const resumed = reopened.db.prepare('SELECT status,pending_files FROM saker_purge_receipts WHERE purge_id=?')
        .get('purge-resume-test')
      assert.equal(resumed.status, 'completed')
      assert.equal(resumed.pending_files, '[]')
    } finally {
      try { filesStore?.close() } catch { /* already closed */ }
      try { reopened?.close() } catch { /* already closed */ }
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  await test('retry and restart never recycle a file referenced by a retained round', async () => {
    const directory = fs.mkdtempSync(path.join(testTempRoot(import.meta.url), 'workspace-admin-guard-'))
    const dbPath = path.join(directory, 'redteam-results', 'results.db')
    const materials = path.join(directory, 'redteam-results', 'materials', 'root-guard')
    fs.mkdirSync(materials, { recursive: true })
    const file = path.join(materials, 'guarded.txt')
    fs.writeFileSync(file, 'guarded bytes')
    let guardedStore = null
    try {
      guardedStore = openStore(dbPath)
      guardedStore.db.prepare(`INSERT INTO business_materials(session_id,id,source_url,digest,record)
        VALUES(?,?,?,?,?)`).run('retained-root', 'retained-material', 'local:guarded', 'guarded-digest',
        JSON.stringify({ id: 'retained-material', name: 'guarded.txt', file, bytes: 13 }))
      assert.equal(managedFileReferencedByAnyRound(guardedStore.db, file), true)
      guardedStore.db.prepare(`INSERT INTO saker_purge_receipts(purge_id,command_id,root_id,started_at,receipt,pending_files,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run('purge-guard', 'cmd-guard', 'purged-root', now,
        JSON.stringify({ title: 'guarded fixture' }), JSON.stringify([{ path: file, bytes: 13 }]),
        'pending-files', now, now)
      const guarded = recyclePurgeFiles(guardedStore, 'purge-guard')
      assert.equal(guarded.moved, 0)
      assert.equal(guarded.remaining, 0)
      assert.equal(fs.existsSync(file), true, 'a retained reference must keep the file readable')
      assert.equal(guarded.skipped.some(item => item.reason === 'referenced-by-retained-round'), true)
      const guardedReceipt = guardedStore.db.prepare('SELECT status,pending_files,receipt FROM saker_purge_receipts WHERE purge_id=?')
        .get('purge-guard')
      assert.equal(guardedReceipt.status, 'completed')
      assert.equal(guardedReceipt.pending_files, '[]')
      assert.equal(JSON.parse(guardedReceipt.receipt).fileRecycle.skipped.length, 1)

      guardedStore.db.prepare('DELETE FROM business_materials WHERE session_id=? AND id=?')
        .run('retained-root', 'retained-material')
      guardedStore.db.prepare(`INSERT INTO saker_purge_receipts(purge_id,command_id,root_id,started_at,receipt,pending_files,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run('purge-guard-free', 'cmd-guard-free', 'purged-root', now + 1,
        JSON.stringify({ title: 'free fixture' }), JSON.stringify([{ path: file, bytes: 13 }]),
        'pending-files', now + 1, now + 1)
      const free = recyclePurgeFiles(guardedStore, 'purge-guard-free')
      assert.equal(free.moved, 1)
      assert.equal(fs.existsSync(file), false)
    } finally {
      try { guardedStore?.close() } catch { /* already closed */ }
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  await test('a reference added during the move restores the managed file', async () => {
    const directory = fs.mkdtempSync(path.join(testTempRoot(import.meta.url), 'workspace-admin-race-'))
    const dbPath = path.join(directory, 'redteam-results', 'results.db')
    const materials = path.join(directory, 'redteam-results', 'materials', 'root-race')
    fs.mkdirSync(materials, { recursive: true })
    const file = path.join(materials, 'race.txt')
    fs.writeFileSync(file, 'race bytes')
    let raceStore = null
    const originalRename = fs.renameSync
    let injected = false
    try {
      raceStore = openStore(dbPath)
      raceStore.db.prepare(`INSERT INTO saker_purge_receipts(purge_id,command_id,root_id,started_at,receipt,pending_files,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run('purge-race', 'cmd-race', 'purged-root', now,
        JSON.stringify({ title: 'race fixture' }), JSON.stringify([{ path: file, bytes: 10 }]),
        'pending-files', now, now)
      fs.renameSync = (from, to) => {
        originalRename(from, to)
        if (!injected) {
          injected = true
          raceStore.db.prepare(`INSERT INTO business_materials(session_id,id,source_url,digest,record)
            VALUES(?,?,?,?,?)`).run('retained-race', 'race-material', 'local:race', 'race-digest',
            JSON.stringify({ id: 'race-material', name: 'race.txt', file, bytes: 10 }))
        }
      }
      const result = recyclePurgeFiles(raceStore, 'purge-race')
      assert.equal(injected, true)
      assert.equal(result.moved, 0)
      assert.equal(fs.existsSync(file), true, 'the post-move reference must restore the original file')
      assert.equal(result.skipped.some(item => item.reason === 'referenced-by-retained-round-restored'), true)
      const receipt = raceStore.db.prepare('SELECT status,pending_files,receipt FROM saker_purge_receipts WHERE purge_id=?')
        .get('purge-race')
      assert.equal(receipt.status, 'completed')
      assert.equal(receipt.pending_files, '[]')
      assert.equal(JSON.parse(receipt.receipt).fileRecycle.skipped.length, 1)
    } finally {
      fs.renameSync = originalRename
      try { raceStore?.close() } catch { /* already closed */ }
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  await test('purge reports pending files instead of rejecting after a directory conflict', async () => {
    const directory = fs.mkdtempSync(path.join(testTempRoot(import.meta.url), 'workspace-admin-blocked-'))
    const dbPath = path.join(directory, 'redteam-results', 'results.db')
    const materials = path.join(directory, 'redteam-results', 'materials', 'root-blocked')
    fs.mkdirSync(materials, { recursive: true })
    const file = path.join(materials, 'blocked.txt')
    fs.writeFileSync(file, 'blocked bytes')
    const blocker = path.join(directory, 'redteam-results', 'materials-trash')
    fs.writeFileSync(blocker, 'not a directory')
    let blockedStore = null
    try {
      blockedStore = openStore(dbPath)
      const rootId = 'root-blocked'
      startTaskPolicy(blockedStore, rootId, {
        mode: 'regular', target: 'https://blocked.example', targetId: 'blocked', projectKey: 'project-blocked',
        hostSessionId: 'host-blocked', question: 'blocked fixture', budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
      }, now + 500000)
      blockedStore.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)').run(
        rootId, 'blocked-material', 'local:blocked', 'blocked-digest',
        JSON.stringify({ id: 'blocked-material', name: 'blocked.txt', file, bytes: 13 }))
      updateTaskProgress(blockedStore, rootId, { cancelled: true })
      archiveTaskRound(blockedStore, rootId, 'desktop-user', now + 500010)
      const listed = workbenchQuery(ctx, blockedStore, { kind: 'manage.list', filter: { state: 'current' }, page: { limit: 100 } })
      const row = listed.data.find(item => item.rootId === rootId)
      const archive = workbenchQuery(ctx, blockedStore, { kind: 'manage.preview', context: { action: 'archive', rounds: [row.roundId] } })
      await workbenchCommand(ctx, blockedStore, { kind: 'round.manage', commandId: 'cmd-blocked-archive',
        context: {}, payload: { previewId: archive.data.previewId, revision: archive.data.revision } })
      const purge = workbenchQuery(ctx, blockedStore, { kind: 'manage.preview', context: { action: 'purge', rounds: [row.roundId] } })
      const result = await workbenchCommand(ctx, blockedStore, { kind: 'round.manage', commandId: 'cmd-blocked-purge',
        context: {}, payload: { previewId: purge.data.previewId, revision: purge.data.revision } })
      assert.equal(result.ok, true)
      assert.equal(result.result.pendingFiles, 1)
      assert.equal(fs.existsSync(file), true)
      const receipt = blockedStore.db.prepare('SELECT status,pending_files FROM saker_purge_receipts WHERE root_id=?').get(rootId)
      assert.equal(receipt.status, 'pending-files')
      assert.equal(JSON.parse(receipt.pending_files).length, 1)
      fs.unlinkSync(blocker)
      const retry = await workbenchCommand(ctx, blockedStore, { kind: 'round.manage', commandId: 'cmd-blocked-retry',
        context: {}, payload: { action: 'recycle' } })
      assert.equal(retry.result.remaining, 0)
      assert.equal(fs.existsSync(file), false)
      assert.equal(blockedStore.db.prepare('SELECT status FROM saker_purge_receipts WHERE root_id=?').get(rootId).status, 'completed')
    } finally {
      try { blockedStore?.close() } catch { /* already closed */ }
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
} finally {
  store.close()
}

await test('F10 skipped management rows identify the task before exposing the raw round id', async () => {
  const isolated = openStore(':memory:')
  try {
    startTaskPolicy(isolated, 'root-skipped', {
      mode: 'regular', target: 'https://skipped.example', targetId: 'skipped', projectKey: 'project-skipped',
      environmentId: 'staging', hostSessionId: 'host-skipped', question: '可识别的归档跳过样例',
      budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
    }, now + 600000)
    const listed = workbenchQuery(ctx, isolated, { kind: 'manage.list', filter: { state: 'current' }, page: { limit: 50 } })
    const row = listed.data.find(item => item.rootId === 'root-skipped')
    assert(row, 'the active fixture must be listed')
    const preview = workbenchQuery(ctx, isolated, {
      kind: 'manage.preview', context: { action: 'archive', rounds: [row.roundId] },
    })
    assert.equal(preview.data.skipped.length, 1)
    const skipped = preview.data.skipped[0]
    assert.equal(skipped.roundId, row.roundId)
    assert.equal(skipped.title, '可识别的归档跳过样例')
    assert.equal(skipped.projectKey, 'project-skipped')
    assert.equal(skipped.environmentId, 'staging')
    assert.ok(Number(skipped.startedAt) > 0)
    assert.match(skipped.reason, /运行|暂停|释放/)
  } finally {
    isolated.close()
  }
})

await test('workspace status is stable, follows renames, and resolves through the root context', async () => {
  const isolated = openStore(':memory:')
  try {
    startTaskPolicy(isolated, 'root-rename', {
      mode: 'regular', target: 'https://rename.example', targetId: 'rename', projectKey: 'project-rename',
      environmentId: 'staging', hostSessionId: 'host-a1', question: 'rename fixture',
      budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
    }, now + 700000)
    saveTaskContext(isolated, 'root-rename', { assets: [], requests: [], checks: [], methods: [] })
    updateTaskProgress(isolated, 'root-rename', { cancelled: true })
    const registry = {
      list: () => [{ id: 'ws-rename', path: 'C:/work/a', title: '旧工作区名', sessionIds: ['host-a1'] }],
      get: id => id === 'ws-rename'
        ? { id: 'ws-rename', path: 'C:/work/a', title: registry.list()[0].title, sessionIds: ['host-a1'] }
        : null,
    }
    const rootCtx = {
      root: {
        workspaceRegistry: registry,
        sessions: { get: id => hostSessions.get(id) || null },
      },
    }
    const first = workbenchQuery(rootCtx, isolated, { kind: 'workspaces.status' })
    assert.equal(first.data.available, true)
    assert.equal(first.data.bindings.find(row => row.project_key === 'project-rename').workspace_title, '旧工作区名')
    const second = workbenchQuery(rootCtx, isolated, { kind: 'workspaces.status' })
    assert.equal(second.sourceRevision, first.sourceRevision, 'an unchanged registry must not advance the status revision')
    registry.list = () => [{ id: 'ws-rename', path: 'C:/work/a', title: '新工作区名', sessionIds: ['host-a1'] }]
    const third = workbenchQuery(rootCtx, isolated, { kind: 'workspaces.status' })
    assert.notEqual(third.sourceRevision, first.sourceRevision)
    assert.equal(third.data.bindings.find(row => row.project_key === 'project-rename').workspace_title, '新工作区名')
    const summary = workbenchQuery(rootCtx, isolated, { kind: 'dashboard.summary' })
    const project = summary.data.directory.projects.find(row => row.projectKey === 'project-rename')
    assert.equal(project.label, '新工作区名')
  } finally {
    isolated.close()
  }
})

await test('a management preview rejects object changes before archive', async () => {
  const isolated = openStore(':memory:')
  try {
    startTaskPolicy(isolated, 'root-preview-stale', {
      mode: 'regular', target: 'https://stale.example', targetId: 'stale', projectKey: 'project-stale',
      environmentId: 'staging', hostSessionId: 'host-a1', question: 'stale preview fixture',
      budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
    }, now + 800000)
    saveTaskContext(isolated, 'root-preview-stale', { assets: [], requests: [], checks: [], methods: [] })
    registerFinding(isolated, 'root-preview-stale', 'pentest', {
      title: 'first finding', severity: 'medium', summary: 'fixture',
      target: 'https://stale.example', status: 'pending',
    })
    updateTaskProgress(isolated, 'root-preview-stale', { cancelled: true })
    const listed = workbenchQuery(ctx, isolated, { kind: 'manage.list', filter: { state: 'current' }, page: { limit: 50 } })
    const target = listed.data.find(row => row.rootId === 'root-preview-stale')
    assert(target, 'the stale fixture must be listed')
    const preview = workbenchQuery(ctx, isolated, {
      kind: 'manage.preview', context: { action: 'archive', rounds: [target.roundId] },
    })
    registerFinding(isolated, 'root-preview-stale', 'pentest', {
      title: 'second finding added after preview', severity: 'low', summary: 'fixture',
      target: 'https://stale.example', status: 'pending',
    })
    await assert.rejects(workbenchCommand(ctx, isolated, {
      kind: 'round.manage', commandId: 'cmd-stale-object-change', context: {},
      payload: { previewId: preview.data.previewId, revision: preview.data.revision },
    }), /记录有变化|重新预览|预览已失效/)
    const refreshed = workbenchQuery(ctx, isolated, {
      kind: 'manage.preview', context: { action: 'archive', rounds: [target.roundId] },
    })
    const archived = await workbenchCommand(ctx, isolated, {
      kind: 'round.manage', commandId: 'cmd-stale-object-refresh', context: {},
      payload: { previewId: refreshed.data.previewId, revision: refreshed.data.revision },
    })
    assert.equal(archived.result.action, 'archive')
  } finally {
    isolated.close()
  }
})

await test('a management preview rejects equal-count object revision changes', async () => {
  const isolated = openStore(':memory:')
  try {
    startTaskPolicy(isolated, 'root-preview-equal', {
      mode: 'regular', target: 'https://equal.example', targetId: 'equal', projectKey: 'project-equal',
      environmentId: 'staging', hostSessionId: 'host-a1', question: 'equal count preview fixture',
      budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
    }, now + 800000)
    saveTaskContext(isolated, 'root-preview-equal', { assets: [], requests: [], checks: [], methods: [] })
    registerFinding(isolated, 'root-preview-equal', 'pentest', {
      title: 'equal count finding', severity: 'medium', summary: 'fixture',
      target: 'https://equal.example', status: 'pending',
    })
    updateTaskProgress(isolated, 'root-preview-equal', { cancelled: true })
    const listed = workbenchQuery(ctx, isolated, { kind: 'manage.list', filter: { state: 'current' }, page: { limit: 50 } })
    const target = listed.data.find(row => row.rootId === 'root-preview-equal')
    const preview = workbenchQuery(ctx, isolated, {
      kind: 'manage.preview', context: { action: 'archive', rounds: [target.roundId] },
    })
    const object = isolated.db.prepare(`SELECT object_kind,owner_id,object_id,object_version,record
      FROM saker_round_objects WHERE root_id=? AND started_at=? LIMIT 1`).get(target.rootId, target.startedAt)
    assert(object, 'the equal-count fixture must have a round object')
    const record = JSON.parse(object.record)
    record.revisionProbe = 'changed-without-count-change'
    isolated.db.prepare(`UPDATE saker_round_objects SET object_version=?,record=?
      WHERE root_id=? AND started_at=? AND object_kind=? AND owner_id=? AND object_id=? AND object_version=?`).run(
      String(Number(object.object_version) + 1), JSON.stringify(record), target.rootId, target.startedAt,
      object.object_kind, object.owner_id, object.object_id, object.object_version)
    const unchangedCounts = workbenchQuery(ctx, isolated, {
      kind: 'manage.list', filter: { state: 'current' }, page: { limit: 50 },
    }).data.find(row => row.roundId === target.roundId)
    assert.deepEqual(unchangedCounts.counts, target.counts, 'the revision change must not change counts')
    await assert.rejects(workbenchCommand(ctx, isolated, {
      kind: 'round.manage', commandId: 'cmd-equal-object-change', context: {},
      payload: { previewId: preview.data.previewId, revision: preview.data.revision },
    }), /记录有变化|重新预览|预览已失效/)
    const refreshed = workbenchQuery(ctx, isolated, {
      kind: 'manage.preview', context: { action: 'archive', rounds: [target.roundId] },
    })
    const archived = await workbenchCommand(ctx, isolated, {
      kind: 'round.manage', commandId: 'cmd-equal-object-refresh', context: {},
      payload: { previewId: refreshed.data.previewId, revision: refreshed.data.revision },
    })
    assert.equal(archived.result.action, 'archive')
  } finally {
    isolated.close()
  }
})

await test('management revalidates object revisions after taking the write lock', async () => {
  const isolated = openStore(':memory:')
  try {
    startTaskPolicy(isolated, 'root-preview-lock', {
      mode: 'regular', target: 'https://lock.example', targetId: 'lock', projectKey: 'project-lock',
      environmentId: 'prod', hostSessionId: 'host-a1', question: 'write-lock preview fixture',
      budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
    }, now + 800000)
    saveTaskContext(isolated, 'root-preview-lock', { assets: [], requests: [], checks: [], methods: [] })
    registerFinding(isolated, 'root-preview-lock', 'pentest', {
      title: 'lock race finding', severity: 'high', summary: 'fixture',
      target: 'https://lock.example', status: 'pending',
    })
    updateTaskProgress(isolated, 'root-preview-lock', { cancelled: true })
    const listed = workbenchQuery(ctx, isolated, { kind: 'manage.list', filter: { state: 'current' }, page: { limit: 50 } })
    const target = listed.data.find(row => row.rootId === 'root-preview-lock')
    const preview = workbenchQuery(ctx, isolated, {
      kind: 'manage.preview', context: { action: 'purge', rounds: [target.roundId] },
    })
    const originalExec = isolated.db.exec.bind(isolated.db)
    let injected = false
    isolated.db.exec = function (sql) {
      if (!injected && String(sql).trim().toUpperCase() === 'BEGIN IMMEDIATE') {
        injected = true
        const object = isolated.db.prepare(`SELECT object_kind,owner_id,object_id,object_version,record
          FROM saker_round_objects WHERE root_id=? AND started_at=? LIMIT 1`).get(target.rootId, target.startedAt)
        const record = JSON.parse(object.record)
        record.revisionProbe = 'changed-before-write-lock'
        isolated.db.prepare(`UPDATE saker_round_objects SET object_version=?,record=?
          WHERE root_id=? AND started_at=? AND object_kind=? AND owner_id=? AND object_id=? AND object_version=?`).run(
          String(Number(object.object_version) + 1), JSON.stringify(record), target.rootId, target.startedAt,
          object.object_kind, object.owner_id, object.object_id, object.object_version)
      }
      return originalExec(sql)
    }
    await assert.rejects(workbenchCommand(ctx, isolated, {
      kind: 'round.manage', commandId: 'cmd-write-lock-object-change', context: {},
      payload: { previewId: preview.data.previewId, revision: preview.data.revision },
    }), /记录有变化|重新预览|预览已失效/)
    const findingCount = isolated.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE session_id=?')
      .get(target.rootId).n
    const receiptCount = isolated.db.prepare('SELECT COUNT(*) AS n FROM saker_purge_receipts WHERE root_id=?')
      .get(target.rootId).n
    assert.equal(findingCount, 1, 'a stale purge must not delete the finding')
    assert.equal(receiptCount, 0, 'a stale purge must not create a cleanup receipt')
  } finally {
    isolated.close()
  }
})

await test('management revalidates shared dependency changes inside the write transaction', async () => {
  const isolated = openStore(':memory:')
  try {
    for (const [rootId, question] of [['root-shared-selected', 'selected'], ['root-shared-retained', 'retained']]) {
      startTaskPolicy(isolated, rootId, {
        mode: 'regular', target: 'https://shared.example', targetId: 'shared', projectKey: 'project-shared',
        environmentId: 'prod', hostSessionId: 'host-a1', question,
        budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
      }, now + 800000)
      saveTaskContext(isolated, rootId, { assets: [], requests: [], checks: [], methods: [] })
      registerFinding(isolated, rootId, 'pentest', {
        title: rootId + ' finding', severity: 'medium', summary: 'fixture',
        target: 'https://shared.example', status: 'pending',
      })
      updateTaskProgress(isolated, rootId, { cancelled: true })
    }
    const listed = workbenchQuery(ctx, isolated, { kind: 'manage.list', filter: { state: 'current' }, page: { limit: 50 } })
    const selected = listed.data.find(row => row.rootId === 'root-shared-selected')
    const retained = listed.data.find(row => row.rootId === 'root-shared-retained')
    const preview = workbenchQuery(ctx, isolated, {
      kind: 'manage.preview', context: { action: 'purge', rounds: [selected.roundId] },
    })
    const object = isolated.db.prepare(`SELECT object_kind,owner_id,object_id,object_version,record
      FROM saker_round_objects WHERE root_id=? AND started_at=? LIMIT 1`).get(selected.rootId, selected.startedAt)
    const originalExec = isolated.db.exec.bind(isolated.db)
    let injected = false
    isolated.db.exec = function (sql) {
      if (!injected && String(sql).trim().toUpperCase() === 'BEGIN IMMEDIATE') {
        injected = true
        isolated.db.prepare(`INSERT INTO saker_round_objects(
          root_id,started_at,object_kind,owner_id,object_id,object_version,attribution,record,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?)`).run(retained.rootId, retained.startedAt, object.object_kind,
          object.owner_id, object.object_id, object.object_version, 'reference', object.record, Date.now())
      }
      return originalExec(sql)
    }
    await assert.rejects(workbenchCommand(ctx, isolated, {
      kind: 'round.manage', commandId: 'cmd-write-lock-shared-change', context: {},
      payload: { previewId: preview.data.previewId, revision: preview.data.revision },
    }), /共享原件有变化|记录有变化|重新预览/)
    assert.equal(isolated.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE session_id=?').get(selected.rootId).n, 1)
  } finally {
    isolated.close()
  }
})

await test('an old task-list cursor is invalidated when workspace A is removed', async () => {
  const isolated = openStore(':memory:')
  try {
    let registry = [{ id: 'ws-cursor-a', path: 'C:/work/a', title: 'A', sessionIds: ['host-a1'] }]
    const cursorCtx = {
      workspaceRegistry: {
        list: () => registry,
        get: id => registry.find(item => item.id === id) || null,
      },
      sessions: { get: id => hostSessions.get(id) || null },
    }
    for (let index = 0; index < 60; index += 1) {
      const rootId = 'root-cursor-' + index
      startTaskPolicy(isolated, rootId, {
        mode: 'regular', target: 'https://cursor.example', targetId: 'cursor',
        projectKey: 'project-cursor', hostSessionId: 'host-a1',
        question: 'cursor fixture ' + index, budget: { toolCalls: 10, modelCalls: 2, workers: 0 },
      }, now + 900000 + index * 1000)
      saveTaskContext(isolated, rootId, { assets: [], requests: [], checks: [], methods: [] })
      updateTaskProgress(isolated, rootId, { cancelled: true })
    }
    const first = workbenchQuery(cursorCtx, isolated, {
      kind: 'roots.list', filter: { history: 'all' }, context: { scope: 'current' }, page: { limit: 50 },
    })
    assert.equal(first.data.length, 50)
    assert.ok(first.page.nextCursor, 'the first page must expose a cursor')
    registry = []
    const stale = workbenchQuery(cursorCtx, isolated, {
      kind: 'roots.list', filter: { history: 'all' }, context: { scope: 'current' },
      page: { limit: 50, cursor: first.page.nextCursor },
    })
    assert.equal(stale.stale, true)
    assert.equal(stale.data.length, 0)
    assert.ok(stale.notices.some(notice => /回到第一页|原选中记录/.test(notice)), JSON.stringify(stale.notices))
  } finally {
    isolated.close()
  }
})

await test('workspace status reports unavailable when the registry service is absent', () => {
  const isolated = openStore(':memory:')
  try {
    const status = workbenchQuery({}, isolated, { kind: 'workspaces.status' })
    assert.equal(status.data.available, false)
    assert.equal(status.data.state, 'unavailable')
  } finally {
    isolated.close()
  }
})

if (failed) {
  console.log('\n' + failed + ' workspace admin checks failed')
  process.exitCode = 1
} else {
  console.log('workspace admin checks passed')
}
