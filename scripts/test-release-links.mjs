import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { releaseLinkFailures } from './lib/release-links.mjs'
import { testTempRoot } from './lib/test-temp-root.mjs'

const root = testTempRoot(import.meta.url)
const home = mkdtempSync(join(root, 'release-links-'))
const payload = join(home, 'payload')
let failed = 0
try {
  const demo = JSON.parse(readFileSync(join(process.cwd(), 'docs', 'demo', 'cases.json'), 'utf8'))
  assert.equal(demo.synthetic, true)
  assert.equal(demo.network, false)
  assert.equal(demo.cases.length, 5)
  assert(demo.cases.every(item => item.expected && item.label))
  assert(!/https?:\/\/(?!demo\.invalid|example\.invalid)/.test(JSON.stringify(demo)))
  const isolatedHome = mkdtempSync(join(root, 'demo-home-'))
  try {
    const expected = readFileSync(join(process.cwd(), 'docs', 'demo', 'expected.md'), 'utf8')
    assert(expected.includes('正常') && expected.includes('缺证') && expected.includes('未归属') && expected.includes('受阻') && expected.includes('更正'))
    assert.equal(existsSync(join(isolatedHome, 'redteam-results')), false,
      'reading the offline demo must not create a daily results database')
  } finally { rmSync(isolatedHome, { recursive: true, force: true }) }
  mkdirSync(join(payload, 'docs'), { recursive: true })
  const packageVersion = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')).version
  cpSync(join(process.cwd(), 'README.md'), join(payload, 'README.md'))
  cpSync(join(process.cwd(), 'LICENSE'), join(payload, 'LICENSE'))
  cpSync(join(process.cwd(), 'THIRD_PARTY_NOTICES.md'), join(payload, 'THIRD_PARTY_NOTICES.md'))
  for (const file of new Set(['getting-started.md', 'plugin-list.md', 'features.md', 'boundaries.md',
    'development.md', 'release-format.md', 'host-capabilities.md', 'architecture.md',
    'release-v0.9.95.md', 'release-v0.9.96.md', `release-v${packageVersion}.md`]))
    cpSync(join(process.cwd(), 'docs', file), join(payload, 'docs', file))
  cpSync(join(process.cwd(), 'docs', 'demo'), join(payload, 'docs', 'demo'), { recursive: true })
  cpSync(join(process.cwd(), 'docs', 'media'), join(payload, 'docs', 'media'), { recursive: true })
  assert.deepEqual(releaseLinkFailures(payload), [], 'the shipped documentation must resolve all relative links')
  rmSync(join(payload, 'docs', 'demo', 'README.md'))
  const missing = releaseLinkFailures(payload)
  assert(missing.some(item => item.replaceAll('\\', '/').includes('docs/demo/README.md')), 'deleting a referenced file must fail the link check')
  writeFileSync(join(payload, 'docs', 'case.md'), '[case](demo/CASES.json)\n')
  const wrongCase = releaseLinkFailures(payload)
  assert(wrongCase.some(item => item.replaceAll('\\', '/').includes('docs/case.md')), 'case-mismatched links must fail on Windows too')
  console.log('release link checks passed')
} catch (error) {
  failed += 1
  console.log('FAIL release link checks: ' + (error.stack || error))
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
}
process.exitCode = failed ? 1 : 0
