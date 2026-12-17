import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  V2_EVIDENCE_MANIFEST_SCHEMA,
  V2_FINAL_STATUS_SCHEMA,
  sha256File,
  verifyReleaseEvidenceBinding,
} from './lib/release-evidence-binding.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workspace = resolve(repo, '..')
const tempRoot = join(workspace, '_ref', 'tmp')
mkdirSync(tempRoot, { recursive: true })
const fixtureRoot = mkdtempSync(join(tempRoot, 'saker-release-binding-'))
let sequence = 0

function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2))
}

function createFixture() {
  sequence += 1
  const root = join(fixtureRoot, `case-${sequence}`)
  const candidateRepo = join(root, 'repo')
  const evidenceDir = join(root, 'delivery')
  const releaseDir = join(candidateRepo, 'dist', 'releases')
  mkdirSync(join(evidenceDir, 'evidence', 'rows'), { recursive: true })
  mkdirSync(releaseDir, { recursive: true })
  const version = '9.9.106-fixture'
  const buildId = '123456789abc'
  const archive = join(releaseDir, `Saker-${version}-desktop.zip`)
  writeFileSync(archive, `synthetic archive ${sequence}\n`)
  const zipSha256 = sha256File(archive)
  const latestPath = join(releaseDir, 'LATEST.json')
  writeJson(latestPath, {
    schema: 'saker.desktop-latest/1',
    version,
    buildId,
    zipSha256,
    zip: `Saker-${version}-desktop.zip`,
  })
  const tableName = '签字总表-已填.csv'
  const tablePath = join(evidenceDir, tableName)
  writeFileSync(tablePath, '编号,判定\nX12,PASS\n')
  const tableSha = sha256File(tablePath)
  const evidenceName = 'evidence/rows/case.txt'
  const evidencePath = join(evidenceDir, ...evidenceName.split('/'))
  writeFileSync(evidencePath, 'synthetic evidence\n')
  const evidenceSha = sha256File(evidencePath)
  const manifestName = 'evidence/MANIFEST.json'
  const manifestPath = join(evidenceDir, ...manifestName.split('/'))
  const manifest = {
    schema: V2_EVIDENCE_MANIFEST_SCHEMA,
    version,
    buildId,
    zipSha256,
    acceptanceTablePath: tableName,
    acceptanceTableSha256: tableSha,
    entries: [
      { path: evidenceName, sha256: evidenceSha },
      { path: tableName, sha256: tableSha },
    ],
  }
  writeJson(manifestPath, manifest)
  const manifestSha = sha256File(manifestPath)
  const statusPath = join(evidenceDir, 'FINAL-STATUS.json')
  const status = {
    schema: V2_FINAL_STATUS_SCHEMA,
    version,
    buildId,
    zipSha256,
    acceptanceTable: { path: tableName, sha256: tableSha },
    evidenceManifest: { path: manifestName, sha256: manifestSha },
  }
  writeJson(statusPath, status)
  return {
    root, candidateRepo, evidenceDir, releaseDir, archive, latestPath,
    evidencePath, tablePath, manifestPath, statusPath, status, manifest, version, buildId,
  }
}

let failed = 0
function test(name, fn) {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}: ${error.stack || error.message}`)
  }
}

try {
  test('valid archive, final status, evidence manifest and table binding passes', () => {
    const fixture = createFixture()
    const result = verifyReleaseEvidenceBinding({ repo: fixture.candidateRepo, evidenceDir: fixture.evidenceDir })
    assert.equal(result.ok, true, result.errors.join('; '))
    assert.equal(result.details.version, fixture.version)
    assert.equal(result.details.entryCount, 2)
  })

  test('changed archive fails candidate binding', () => {
    const fixture = createFixture()
    writeFileSync(fixture.archive, 'replacement archive\n')
    const result = verifyReleaseEvidenceBinding({ repo: fixture.candidateRepo, evidenceDir: fixture.evidenceDir })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.includes('候选归档摘要')))
  })

  test('missing FINAL-STATUS fails', () => {
    const fixture = createFixture()
    unlinkSync(fixture.statusPath)
    const result = verifyReleaseEvidenceBinding({ repo: fixture.candidateRepo, evidenceDir: fixture.evidenceDir })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.includes('FINAL-STATUS.json 缺失')))
  })

  test('changed acceptance table fails without trusting status hash', () => {
    const fixture = createFixture()
    writeFileSync(fixture.tablePath, '编号,判定\nX12,BLOCKED\n')
    const result = verifyReleaseEvidenceBinding({ repo: fixture.candidateRepo, evidenceDir: fixture.evidenceDir })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.includes('签字总表 摘要不符')))
  })

  test('changed evidence manifest fails even when status still names the old digest', () => {
    const fixture = createFixture()
    writeFileSync(fixture.manifestPath, `${readFileSync(fixture.manifestPath, 'utf8')}\n`)
    const result = verifyReleaseEvidenceBinding({ repo: fixture.candidateRepo, evidenceDir: fixture.evidenceDir })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.includes('证据清单 摘要不符')))
  })

  test('changed listed evidence fails', () => {
    const fixture = createFixture()
    writeFileSync(fixture.evidencePath, 'tampered evidence\n')
    const result = verifyReleaseEvidenceBinding({ repo: fixture.candidateRepo, evidenceDir: fixture.evidenceDir })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.includes('证据清单条目 摘要不符')))
  })

  test('removed status declarations fail', () => {
    const fixture = createFixture()
    const status = JSON.parse(readFileSync(fixture.statusPath, 'utf8'))
    delete status.acceptanceTable
    writeJson(fixture.statusPath, status)
    const result = verifyReleaseEvidenceBinding({ repo: fixture.candidateRepo, evidenceDir: fixture.evidenceDir })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.includes('签字总表 缺少路径与摘要声明')))
  })

  test('manifest mismatch and path traversal fail closed', () => {
    const fixture = createFixture()
    const manifest = JSON.parse(readFileSync(fixture.manifestPath, 'utf8'))
    manifest.buildId = 'ffffffffffff'
    manifest.entries.push({ path: '../outside.txt', sha256: '0'.repeat(64) })
    writeJson(fixture.manifestPath, manifest)
    const status = JSON.parse(readFileSync(fixture.statusPath, 'utf8'))
    status.evidenceManifest.sha256 = sha256File(fixture.manifestPath)
    writeJson(fixture.statusPath, status)
    const result = verifyReleaseEvidenceBinding({ repo: fixture.candidateRepo, evidenceDir: fixture.evidenceDir })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.includes('证据清单 buildId 不一致')))
    assert.ok(result.errors.some((error) => error.includes('路径必须为目录内相对路径')))
  })
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true })
}

if (failed) process.exitCode = 1
