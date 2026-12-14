import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js'

const repo = path.resolve(import.meta.dirname, '..')
const catalog = JSON.parse(fs.readFileSync(
  path.join(repo, 'plugins/dsh-redteam-results/lib/test-modules/catalog.json'), 'utf8')).modules
assert.equal(catalog.length, 54)

for (const module of catalog) {
  const response = await dispatch({}, null, 'catalog.evaluate', { moduleId: module.id, input: {} })
  assert.equal(response.ok, true, module.id + ' did not return ok')
  assert.equal(response.moduleId, module.id)
  assert.equal(response.result.moduleId, module.id, module.id + ' returned another module id')
  assert.equal(typeof response.result.ruleVersion, 'string', module.id + ' missing ruleVersion')
}

console.log('ok   all 54 catalog modules expose a local evaluator')
