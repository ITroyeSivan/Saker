import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

export const V2_FINAL_STATUS_SCHEMA = 'saker.v2-final-status/1'
export const V2_EVIDENCE_MANIFEST_SCHEMA = 'saker.v2-evidence-manifest/1'

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function safeRelativePath(root, value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const name = value.trim()
  if (isAbsolute(name) || name.includes('\\') || name.includes(':') || name.startsWith('/')) return null
  if (name.split('/').some((part) => !part || part === '.' || part === '..')) return null
  const full = resolve(root, ...name.split('/'))
  const rel = relative(resolve(root), full)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return { name: rel.replaceAll('\\', '/'), full }
}

function readJson(file, label, errors) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    errors.push(`${label} 无法读取或不是合法 JSON：${error.message}`)
    return null
  }
}

function checkHash(root, descriptor, label, errors) {
  if (!descriptor || typeof descriptor !== 'object') {
    errors.push(`${label} 缺少路径与摘要声明`)
    return null
  }
  const safe = safeRelativePath(root, descriptor.path)
  if (!safe) {
    errors.push(`${label} 路径必须为目录内相对路径`)
    return null
  }
  if (!existsSync(safe.full) || !statSync(safe.full).isFile()) {
    errors.push(`${label} 文件缺失：${safe.name}`)
    return null
  }
  const actual = sha256File(safe.full)
  if (actual !== String(descriptor.sha256 || '').toLowerCase()) {
    errors.push(`${label} 摘要不符：${safe.name}`)
  }
  return { ...safe, actualSha256: actual }
}

export function verifyReleaseEvidenceBinding({
  repo,
  evidenceDir,
  statusPath = join(evidenceDir, 'FINAL-STATUS.json'),
} = {}) {
  const errors = []
  if (!repo || !evidenceDir) throw new Error('repo and evidenceDir are required')
  const repository = resolve(repo)
  const evidence = resolve(evidenceDir)
  const statusFile = resolve(statusPath)
  if (!existsSync(statusFile) || !statSync(statusFile).isFile()) {
    return { ok: false, errors: ['FINAL-STATUS.json 缺失'], details: null }
  }
  const status = readJson(statusFile, 'FINAL-STATUS.json', errors)
  if (!status) return { ok: false, errors, details: null }
  if (status.schema !== V2_FINAL_STATUS_SCHEMA) errors.push('FINAL-STATUS schema 不匹配')
  const version = String(status.version || '').trim()
  const buildId = String(status.buildId || '').trim()
  const zipSha256 = String(status.zipSha256 || '').trim().toLowerCase()
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(version)) errors.push('FINAL-STATUS version 不合法')
  if (!/^[a-f0-9]{12,64}$/i.test(buildId)) errors.push('FINAL-STATUS buildId 不合法')
  if (!/^[a-f0-9]{64}$/i.test(zipSha256)) errors.push('FINAL-STATUS zipSha256 不合法')

  const latestPath = join(repository, 'dist', 'releases', 'LATEST.json')
  const archivePath = join(repository, 'dist', 'releases', `Saker-${version}-desktop.zip`)
  const latest = existsSync(latestPath) ? readJson(latestPath, 'LATEST.json', errors) : null
  if (!latest) errors.push('LATEST.json 缺失')
  if (latest) {
    if (String(latest.version || '') !== version) errors.push('FINAL-STATUS 与 LATEST.version 不一致')
    if (String(latest.buildId || '') !== buildId) errors.push('FINAL-STATUS 与 LATEST.buildId 不一致')
    if (String(latest.zipSha256 || '').toLowerCase() !== zipSha256) errors.push('FINAL-STATUS 与 LATEST.zipSha256 不一致')
  }
  if (!existsSync(archivePath) || !statSync(archivePath).isFile()) {
    errors.push(`候选归档缺失：Saker-${version}-desktop.zip`)
  } else if (sha256File(archivePath) !== zipSha256) {
    errors.push('候选归档摘要与 FINAL-STATUS.zipSha256 不一致')
  }

  const table = checkHash(evidence, status.acceptanceTable, '签字总表', errors)
  const manifest = checkHash(evidence, status.evidenceManifest, '证据清单', errors)
  let manifestData = null
  let entryCount = 0
  if (manifest) {
    manifestData = readJson(manifest.full, '证据清单', errors)
    if (manifestData) {
      if (manifestData.schema !== V2_EVIDENCE_MANIFEST_SCHEMA) errors.push('证据清单 schema 不匹配')
      if (String(manifestData.version || '') !== version) errors.push('证据清单 version 不一致')
      if (String(manifestData.buildId || '') !== buildId) errors.push('证据清单 buildId 不一致')
      if (String(manifestData.zipSha256 || '').toLowerCase() !== zipSha256) errors.push('证据清单 zipSha256 不一致')
      if (String(manifestData.acceptanceTablePath || '') !== String(status.acceptanceTable?.path || '')) {
        errors.push('证据清单签字总表路径不一致')
      }
      if (String(manifestData.acceptanceTableSha256 || '').toLowerCase() !== String(status.acceptanceTable?.sha256 || '').toLowerCase()) {
        errors.push('证据清单签字总表摘要声明不一致')
      }
      if (!Array.isArray(manifestData.entries) || manifestData.entries.length === 0) {
        errors.push('证据清单 entries 必须非空')
      } else {
        entryCount = manifestData.entries.length
        const seen = new Set()
        for (const item of manifestData.entries) {
          if (!item || typeof item !== 'object') {
            errors.push('证据清单条目格式不合法')
            continue
          }
          const checked = checkHash(evidence, item, '证据清单条目', errors)
          if (!checked) continue
          if (seen.has(checked.name)) errors.push(`证据清单条目重复：${checked.name}`)
          seen.add(checked.name)
          if (item.path === manifest.name || item.path === relative(evidence, statusFile).replaceAll('\\', '/')) {
            errors.push(`证据清单不得自引用：${item.path}`)
          }
        }
        if (table) {
          const declared = manifestData.entries.find((item) => item?.path === table.name)
          if (!declared) errors.push('证据清单未登记签字总表')
          else if (String(declared.sha256 || '').toLowerCase() !== table.actualSha256) errors.push('证据清单签字总表条目摘要不一致')
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    details: {
      version, buildId, zipSha256,
      archive: `dist/releases/Saker-${version}-desktop.zip`,
      acceptanceTable: table?.name || null,
      acceptanceTableSha256: table?.actualSha256 || null,
      evidenceManifest: manifest?.name || null,
      evidenceManifestSha256: manifest?.actualSha256 || null,
      manifestSchema: manifestData?.schema || null,
      entryCount,
    },
  }
}
