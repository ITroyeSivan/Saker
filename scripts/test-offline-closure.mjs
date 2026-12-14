import assert from 'node:assert/strict'
import { assertOfflineDependencyClosure, missingOfflineDependencies } from './lib/offline-closure.mjs'

const release = [
  { name: 'dsh-saker', dependencies: { '@dsh-external/dsh-redteam-results': '1.4.98' } },
  { name: '@dsh-external/dsh-redteam-results', dependencies: {} },
]
assert.deepEqual(missingOfflineDependencies(release), [])
assert.deepEqual(assertOfflineDependencyClosure(release), { verified: true, missing: [] })

const external = [
  { name: 'dsh-saker', dependencies: { 'js-yaml': '^4.2.0' } },
  { name: '@dsh-external/dsh-redteam-results', dependencies: { '@dsh-external/not-shipped': 'file:missing.tgz' } },
]
const missing = missingOfflineDependencies(external)
assert.equal(missing.length, 2)
assert.deepEqual(missing.map(row => row.reason).sort(), ['external-runtime-dependency', 'file-dependency-outside-release'])
assert.throws(() => assertOfflineDependencyClosure(external), error => {
  assert.equal(error.code, 'OFFLINE_DEPENDENCY_MISSING')
  assert.match(error.message, /dsh-saker -> js-yaml/)
  assert.match(error.message, /未修改 profile/)
  return true
})

console.log('ok   offline dependency closure accepts an 11-package local release')
console.log('ok   offline dependency closure rejects external or missing runtime dependencies before install')
