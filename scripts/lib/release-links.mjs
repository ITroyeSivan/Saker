import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

function exactExists(base, relative) {
  let current = base
  for (const part of relative.replaceAll('\\', '/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..') return false
    let entries
    try { entries = readdirSync(current) } catch { return false }
    if (!entries.includes(part)) return false
    current = join(current, part)
  }
  return existsSync(current)
}

function markdownFiles(root) {
  const files = []
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.md')) files.push(full)
    }
  }
  if (existsSync(join(root, 'README.md'))) files.push(join(root, 'README.md'))
  if (existsSync(join(root, 'docs'))) walk(join(root, 'docs'))
  const benchmarkReadme = join(root, 'benchmarks', 'task-effects', 'README.md')
  if (existsSync(benchmarkReadme)) files.push(benchmarkReadme)
  return files
}

export function releaseLinkFailures(root) {
  const failures = []
  for (const file of markdownFiles(root)) {
    const body = readFileSync(file, 'utf8')
    for (const match of body.matchAll(/\]\(([^)\r\n]+)\)/g)) {
      const raw = match[1].trim().replace(/^<|>$/g, '')
      if (!raw || /^(?:https?:|mailto:|#)/i.test(raw)) continue
      const target = decodeURIComponent(raw.split('#')[0])
      const resolved = target ? relative(root, resolve(dirname(file), target)) : ''
      if (!resolved || isAbsolute(resolved) || resolved.startsWith('..') || !exactExists(root, resolved)) {
        failures.push(`${file.slice(root.length + 1)} -> ${raw}`)
      }
    }
  }
  return failures
}

export function assertReleaseLinks(root) {
  const failures = releaseLinkFailures(root)
  if (failures.length) throw new Error(`release Markdown links are not shipped: ${failures.join(', ')}`)
}
