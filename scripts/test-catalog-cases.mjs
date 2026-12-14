import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js'
import { saveCatalogCase } from '../plugins/dsh-redteam-results/lib/catalog-cases.js'

const home = mkdtempSync(join(tmpdir(), 'saker-catalog-cases-'))
let store = openStore(join(home, 'results.db'))
const input = {
  orgId: 'demo', environment: 'prod', snapshotAt: '2026-12-14T09:00:00Z',
  deployments: [{ resourceId: 'R1', ownerId: '甲', sourceRow: 1 }],
  registry: [{ resourceId: 'R1', ownerId: '甲', sourceRow: 1, validFrom: '2026-01-01T00:00:00Z' }],
}

const saved = await dispatch({}, store, 'catalog.case-save', {
  ownerKey: 'personal', moduleId: 'asset-discovery', name: 'A 固定样例', input,
})
assert.equal(saved.ok, true)
assert.equal(saved.case.revision, 1)
assert.equal(saved.case.moduleId, 'asset-discovery')
assert.equal(saved.case.result.summary.matched, 1)

const listed = await dispatch({}, store, 'catalog.case-list', { ownerKey: 'personal', moduleId: 'asset-discovery' })
assert.equal(listed.ok, true)
assert.equal(listed.cases.length, 1)
assert.equal(listed.cases[0].stale, false)

const read = await dispatch({}, store, 'catalog.case-get', { ownerKey: 'personal', id: saved.case.id })
assert.equal(read.ok, true)
assert.equal(read.case.revision, 1)
assert.equal(read.recomputed.summary.matched, 1)
assert.equal(read.case.stale, false)

store.close()
store = openStore(join(home, 'results.db'))
const reopened = await dispatch({}, store, 'catalog.case-get', { ownerKey: 'personal', id: saved.case.id })
assert.equal(reopened.case.name, 'A 固定样例')
assert.equal(reopened.case.revision, 1)
assert.equal(reopened.recomputed.summary.matched, 1)

const changedInput = { ...input, deployments: input.deployments.concat([{ resourceId: 'R2', ownerId: '乙', sourceRow: 2 }]) }
const revised = await dispatch({}, store, 'catalog.case-save', {
  ownerKey: 'personal', moduleId: 'asset-discovery', name: 'A 固定样例', input: changedInput,
  id: saved.case.id, expectedRevision: 1,
})
assert.equal(revised.case.revision, 2)
assert.equal(revised.case.result.summary.missing_registry, 1)

await assert.rejects(dispatch({}, store, 'catalog.case-save', {
  ownerKey: 'personal', moduleId: 'asset-discovery', name: '冲突保存', input,
  id: saved.case.id, expectedRevision: 1,
}), error => error.code === 'REVISION_CONFLICT')

store.db.prepare('UPDATE saker_catalog_cases SET rule_version=? WHERE id=?').run('asset-discovery/0', saved.case.id)
const stale = await dispatch({}, store, 'catalog.case-get', { ownerKey: 'personal', id: saved.case.id })
assert.equal(stale.case.stale, true)
assert.equal(stale.recomputed.ruleVersion, 'asset-discovery/1')

saveCatalogCase(store, { ownerKey: 'other', moduleId: 'asset-discovery', name: '其他范围', input, result: saved.result, ruleVersion: saved.result.ruleVersion })
const isolated = await dispatch({}, store, 'catalog.case-list', { ownerKey: 'personal', moduleId: 'asset-discovery' })
assert.equal(isolated.cases.length, 1)

const deleted = await dispatch({}, store, 'catalog.case-delete', { ownerKey: 'personal', id: saved.case.id })
assert.equal(deleted.deleted, true)
const empty = await dispatch({}, store, 'catalog.case-list', { ownerKey: 'personal', moduleId: 'asset-discovery' })
assert.equal(empty.cases.length, 0)

store.close()
rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
console.log('ok   catalog case save/list/get/delete passed')
