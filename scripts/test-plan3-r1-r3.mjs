// R1 delivery authorization and R3 full-snapshot module copy.
// The R1 cases use the real dispatch path and an isolated SQLite store.
// The R3 cases copy every builtin module through the production registry and
// deep-compare the structured fields that the old UI payload dropped.
import './test-home-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js'
import {
  detailModuleDefinition,
  readModuleDefinition,
  saveModulePersonal,
} from '../plugins/dsh-redteam-results/lib/test-module-registry.js'

const repo = path.resolve(import.meta.dirname, '..')
const store = openStore(':memory:')
let failed = 0
const test = async (name, work) => {
  try {
    await work()
    console.log('ok   ' + name)
  } catch (error) {
    failed += 1
    console.log('FAIL ' + name + ': ' + (error.stack || error.message))
  }
}

const deliveryCall = (ctx, options) => dispatch(ctx, store, 'delivery.bundle', {
  sessionId: 'r1-demo',
  roundId: 'r1-demo:1000',
  ...options,
})

try {
  startTaskPolicy(store, 'r1-demo', { mode: 'regular', budget: { workers: 0 } }, 1000)
  const allowed = await deliveryCall({}, { preview: true })
  assert.equal(allowed.ok, true)
  assert.equal(typeof allowed.snapshot, 'string')

  await test('R1 synchronous denial rejects preview and download with a fixed reason code', async () => {
    const ctx = { get: () => () => false }
    await assert.rejects(deliveryCall(ctx, { preview: true }), error => {
      assert.equal(error.code, 'SCOPE_MISMATCH')
      assert.equal(error.reason, 'delivery-auth-denied')
      return true
    })
    await assert.rejects(deliveryCall(ctx, { expectedSnapshot: allowed.snapshot }), error => {
      assert.equal(error.code, 'SCOPE_MISMATCH')
      assert.equal(error.reason, 'delivery-auth-denied')
      return true
    })
  })

  await test('R1 asynchronous denial is awaited and rejects preview and download', async () => {
    const ctx = { get: () => async () => false }
    await assert.rejects(deliveryCall(ctx, { preview: true }), error => {
      assert.equal(error.code, 'SCOPE_MISMATCH')
      assert.equal(error.reason, 'delivery-auth-denied')
      return true
    })
    await assert.rejects(deliveryCall(ctx, { expectedSnapshot: allowed.snapshot }), error => {
      assert.equal(error.code, 'SCOPE_MISMATCH')
      assert.equal(error.reason, 'delivery-auth-denied')
      return true
    })
  })

  await test('R1 provider read failure rejects preview and download instead of treating it as absent', async () => {
    const ctx = { get: () => { throw new Error('authorizeDelivery unavailable') } }
    await assert.rejects(deliveryCall(ctx, { preview: true }), error => {
      assert.equal(error.code, 'SCOPE_MISMATCH')
      assert.equal(error.reason, 'delivery-auth-unavailable')
      return true
    })
    await assert.rejects(deliveryCall(ctx, { expectedSnapshot: allowed.snapshot }), error => {
      assert.equal(error.code, 'SCOPE_MISMATCH')
      assert.equal(error.reason, 'delivery-auth-unavailable')
      return true
    })
  })

  await test('R1 explicit allow still produces a preview without archive and a download with archive', async () => {
    const ctx = { get: () => async () => true }
    const preview = await deliveryCall(ctx, { preview: true })
    assert.equal(preview.ok, true)
    assert.equal(preview.archive, null)
    assert.equal(typeof preview.snapshot, 'string')
    const download = await deliveryCall(ctx, { expectedSnapshot: preview.snapshot })
    assert.equal(download.ok, true)
    assert.equal(typeof download.archive, 'string')
    assert.ok(download.archive.length > 0)
  })

  await test('R1 legacy no-provider contexts keep the supported whole-session contract', async () => {
    const legacy = await deliveryCall({}, { preview: true })
    assert.equal(legacy.ok, true)
    const proxy = new Proxy({}, {
      get(_target, property) {
        if (property === 'get') return () => undefined
        throw new Error('cannot get property "' + String(property) + '" without inject')
      },
    })
    const proxied = await deliveryCall(proxy, { preview: true })
    assert.equal(proxied.ok, true)
  })

  await test('R3 all 54 builtin modules keep matrix, evidence, workflow and guide fields when copied', async () => {
    const catalog = JSON.parse(fs.readFileSync(
      path.join(repo, 'plugins/dsh-redteam-results/lib/test-modules/catalog.json'), 'utf8')).modules
    assert.equal(catalog.length, 54)
    let matrixModules = 0
    for (const item of catalog) {
      const source = detailModuleDefinition(store, { ref: { ownerKey: 'builtin', id: item.id } })
      const moduleId = 'plan3-copy-' + item.id
      saveModulePersonal(store, {
        moduleSnapshotRef: { id: item.id, version: source.version, digest: source.digest, ownerKey: 'builtin' },
        moduleId,
        name: source.title,
        rootId: '',
      })
      const copy = readModuleDefinition(store, 'personal', moduleId, 1)
      assert.ok(copy, 'copy missing: ' + item.id)
      assert.equal(copy.id, moduleId)
      assert.equal(copy.source, 'personal')
      assert.equal(copy.version, 1)
      const inputs = value => (value || []).map(row => ({
        kind: row.kind || '',
        label: row.label || '',
        required: row.required === true,
        optional: row.optional === true,
      }))
      assert.deepEqual(inputs(copy.inputs), inputs(source.inputs), item.id + ' lost inputs')
      for (const field of ['title', 'purpose', 'instructions', 'inputs', 'outputs', 'operations',
        'deliverable', 'categoryId', 'subcategoryId', 'family', 'userSummary', 'outputSummary',
        'searchAliases', 'guide', 'testMatrix', 'evidence', 'normalControl', 'handoff',
        'safetyBoundary', 'falsePositives', 'knowledgeNeeds', 'requiredCapabilities',
        'sourceRefs', 'workflowRefs', 'capabilityRequests', 'maturity']) {
        if (field === 'inputs') continue
        assert.deepEqual(copy[field], source[field], item.id + ' lost ' + field)
      }
      if ((source.testMatrix || []).length) matrixModules += 1
    }
    assert.equal(matrixModules, 54, 'every builtin module must expose a concrete A/B/C/D matrix')
  })

  await test('R3 client copy handler delegates to module.save with the source snapshot', async () => {
    const client = fs.readFileSync(path.join(repo, 'src/client/index.js'), 'utf8')
    const start = client.indexOf('复制为我的模块')
    const end = client.indexOf('修订个人模块', start)
    assert.ok(start > 0 && end > start, 'copy handler located')
    const block = client.slice(start, end)
    assert.match(block, /module\.save/)
    assert.match(block, /moduleSnapshotRef/)
    assert.match(block, /moduleId:\s*copyDraft\.id/)
    assert.match(block, /name:\s*copyDraft\.title/)
    assert.doesNotMatch(block, /module\.define/)
    assert.doesNotMatch(block, /inputs:\s*detail\.inputs/)
    assert.doesNotMatch(block, /testMatrix/)
  })
} finally {
  store.close()
}

console.log(failed ? failed + ' failed' : 'all R1/R3 plan3 tests passed')
process.exitCode = failed ? 1 : 0
