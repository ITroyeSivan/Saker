// D cases for all 54 builtin modules: copy -> edit -> reopen -> read both
// versions. This is the shared personal-copy mechanism the catalog's D line
// refers to; the deterministic evaluator remains driven by typed input.
import './test-home-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import {
  detailModuleDefinition,
  readModuleDefinition,
  reviseModuleDraft,
  saveModulePersonal,
} from '../plugins/dsh-redteam-results/lib/test-module-registry.js'

const repo = path.resolve(import.meta.dirname, '..')
const boundary = path.resolve(repo, '..', '_ref', 'tmp')
const fixture = mkdtempSync(path.join(boundary, 'module-personalization-'))
const db = path.join(fixture, 'results.db')
const catalog = JSON.parse(fs.readFileSync(
  path.join(repo, 'plugins/dsh-redteam-results/lib/test-modules/catalog.json'), 'utf8')).modules
assert.equal(catalog.length, 54)

let store = openStore(db)
const expected = new Map()
try {
  for (const item of catalog) {
    const source = detailModuleDefinition(store, { ref: { ownerKey: 'builtin', id: item.id } })
    const id = 'personal-' + item.id
    saveModulePersonal(store, {
      moduleSnapshotRef: { id: item.id, version: source.version, digest: source.digest, ownerKey: 'builtin' },
      moduleId: id,
      name: source.title,
      rootId: '',
    })
    const first = readModuleDefinition(store, 'personal', id, 1)
    assert.ok(first, item.id + ' copy missing')
    const note = '个人修订：' + item.id
    const revised = reviseModuleDraft(store, 'personal', {
      baseSnapshotRef: { ownerKey: 'personal', id, version: 1 },
      changes: { userSummary: note },
      reason: 'D personalization case',
    })
    assert.equal(revised.version, 2)
    expected.set(id, { source, note })
  }
} finally {
  store.close()
}

store = openStore(db)
try {
  for (const [id, { source, note }] of expected) {
    const v1 = readModuleDefinition(store, 'personal', id, 1)
    const v2 = readModuleDefinition(store, 'personal', id, 2)
    assert.ok(v1 && v2, id + ' lost a version after reopen')
    assert.equal(v1.userSummary, source.userSummary, id + ' changed the old snapshot')
    assert.equal(v2.userSummary, note, id + ' lost the personal edit after reopen')
    assert.deepEqual(v2.testMatrix, source.testMatrix, id + ' lost matrix after personal edit')
    assert.deepEqual(v2.evidence, source.evidence, id + ' lost evidence after personal edit')
    assert.deepEqual(v2.guide, source.guide, id + ' lost guide after personal edit')
  }
  console.log('ok   54 builtin modules support personal copy, edit, reopen and old-version readback')
} finally {
  store.close()
  rmSync(fixture, { recursive: true, force: true })
}
