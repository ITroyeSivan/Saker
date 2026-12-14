// Intranet installs must not depend on registry resolution. The release
// carries every runtime package; a new non-local dependency is a build bug,
// not something the field operator should discover halfway through an install.
export function missingOfflineDependencies(packages) {
  const names = new Set((packages || []).map(item => String(item?.name || '')).filter(Boolean))
  const missing = []
  for (const item of packages || []) {
    const dependencies = item?.dependencies && typeof item.dependencies === 'object' ? item.dependencies : {}
    for (const [dependency, spec] of Object.entries(dependencies)) {
      if (names.has(dependency)) continue
      if (typeof spec === 'string' && spec.startsWith('file:')) {
        missing.push({ package: String(item.name || ''), dependency, spec, reason: 'file-dependency-outside-release' })
        continue
      }
      missing.push({ package: String(item.name || ''), dependency, spec: String(spec || ''), reason: 'external-runtime-dependency' })
    }
  }
  return missing
}

export function assertOfflineDependencyClosure(packages) {
  const missing = missingOfflineDependencies(packages)
  if (!missing.length) return { verified: true, missing: [] }
  const summary = missing.map(item => `${item.package} -> ${item.dependency}`).join(', ')
  throw Object.assign(new Error(
    `离线安装包缺少运行时依赖闭包：${summary}。请把依赖随包发布，或改用包含缺项的发布包；未修改 profile。`), {
    code: 'OFFLINE_DEPENDENCY_MISSING',
    missing,
  })
}
