// Build a Windows Desktop delivery from the exact current pnpm artifacts.
// Include package contents so install-desktop can verify installed bytes.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, copyFileSync, existsSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { productPluginDirectories } from './lib/product-plugins.mjs'
import { checkPublicContent } from './lib/public-content.mjs'
import { assertReleaseLinks } from './lib/release-links.mjs'

if (process.platform !== 'win32') throw new Error('Desktop release packaging currently supports Windows only.')
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
checkPublicContent(root)
const version = JSON.parse(readFileSync(join(root, 'package.json'))).version
const output = join(root, 'dist', 'releases')
const payload = join(output, `Saker-${version}-desktop`)
if (existsSync(payload)) throw new Error(`Release directory already exists: ${payload}; use a fresh directory after reviewing its contents.`)
mkdirSync(payload, { recursive: true })
const dirs = [root, ...productPluginDirectories(root).map(x => join(root, 'plugins', x))]
const manifest = []
for (const dir of dirs) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json')))
  const name = `${pkg.name.replace(/^@/, '').replaceAll('/', '-')}-${pkg.version}.tgz`
  const artifact = join(dir, name)
  const destination = dir === root ? payload : join(payload, 'plugins', dir.split(/[\\/]/).at(-1))
  mkdirSync(destination, { recursive: true })
  const list = spawnSync('tar', ['-tzf', artifact], { encoding: 'utf8', windowsHide: true })
  if (list.status !== 0 || list.stdout.split(/\r?\n/).filter(Boolean).some(x => !x.startsWith('package/') || x.split('/').includes('..'))) throw new Error(`Invalid package archive: ${name}`)
  const unpack = spawnSync('tar', ['-xzf', artifact, '--strip-components=1', '-C', destination], { encoding: 'utf8', windowsHide: true })
  if (unpack.status !== 0) throw new Error(`Could not extract ${name}`)
  copyFileSync(artifact, join(destination, name))
  manifest.push({ name: pkg.name, version: pkg.version, artifact: dir === root ? name : `plugins/${dir.split(/[\\/]/).at(-1)}/${name}`, sha256: createHash('sha256').update(readFileSync(artifact)).digest('hex') })
}
const manifestSha256 = createHash('sha256').update(JSON.stringify(manifest)).digest('hex')
const buildId = manifestSha256.slice(0, 12)
const builtAt = new Date().toISOString()
// 图片按目录整体带走：写死清单曾漏掉新增截图，交付包的 README 就成了坏图。
const media = readdirSync(join(root, 'docs', 'media'), { withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => `docs/media/${entry.name}`)
  .sort()
const shippedScriptLib = [
  'scripts/lib/product-plugins.mjs',
  'scripts/lib/desktop-artifacts.mjs',
  'scripts/lib/desktop-backup.mjs',
  'scripts/lib/desktop-rollback.mjs',
  'scripts/lib/desktop-shortcut.mjs',
  'scripts/lib/desktop-shortcut-policy.mjs',
  'scripts/lib/host-compat.mjs',
  'scripts/lib/desktop-process.mjs',
  'scripts/lib/desktop-launch.ps1',
  'scripts/lib/desktop-prune-auth-cookies.mjs',
  'scripts/lib/offline-closure.mjs',
]
for (const file of ['scripts/install-desktop.mjs', 'scripts/restore-desktop.mjs', 'scripts/update-desktop-shortcut.mjs', ...shippedScriptLib,
  'docs/getting-started.md', 'docs/plugin-list.md', 'docs/features.md', 'docs/boundaries.md', 'docs/development.md',
  'docs/release-format.md', 'docs/host-capabilities.md', 'docs/architecture.md',
  'docs/demo/README.md', 'docs/demo/cases.json', 'docs/demo/expected.md',
  'LICENSE', 'THIRD_PARTY_NOTICES.md',
  ...media, 'benchmarks/task-effects/README.md', `docs/release-v${version}.md`]) {
  const destination = join(payload, file)
  mkdirSync(dirname(destination), { recursive: true })
  copyFileSync(join(root, file), destination)
}
// 打包当场核对：README 引用的每张图都必须真的在包里。
const readme = readFileSync(join(payload, 'README.md'), 'utf8')
const missingMedia = [...new Set([...readme.matchAll(/docs\/media\/[A-Za-z0-9._-]+/g)].map(match => match[0]))]
  .filter(rel => !existsSync(join(payload, rel)))
if (missingMedia.length) throw new Error(`Release README references media that is not shipped: ${missingMedia.join(', ')}`)
assertReleaseLinks(payload)
// Copy only user documentation, never recursive development directories.
writeFileSync(join(payload, 'packages.json'), JSON.stringify(manifest, null, 2) + '\n')
writeFileSync(join(payload, 'build-info.json'), JSON.stringify({
  schema: 'saker.desktop-build/1',
  name: 'Saker Desktop',
  version,
  buildId,
  builtAt,
  packageCount: manifest.length,
  manifestSha256,
}, null, 2) + '\n')
const zip = payload + '.zip'
const result = spawnSync('tar', ['-a', '-c', '-f', zip, '-C', output, payload.split(/[\\/]/).at(-1)], {
  encoding: 'utf8', windowsHide: true, env: process.env,
})
if (result.error || result.status !== 0) throw result.error || new Error('Desktop release ZIP creation failed: ' + result.stderr)
const zipSha256 = createHash('sha256').update(readFileSync(zip)).digest('hex')
const rootArtifact = manifest[0]
const resultsArtifact = manifest.find(item => item.name === '@dsh-external/dsh-redteam-results')
if (!rootArtifact || !resultsArtifact) throw new Error('Release manifest is missing the root or results package')
const checksumName = zip.split(/[\\/]/).at(-1) + '.sha256'
writeFileSync(join(output, checksumName), `${zipSha256.toLowerCase()}  ${zip.split(/[\\/]/).at(-1)}\n`)
const checksumLines = [
  `${zipSha256}  ${zip.split(/[\\/]/).at(-1)}`,
  `${rootArtifact.sha256.toUpperCase()}  ${rootArtifact.artifact.split('/').at(-1)}`,
  `${resultsArtifact.sha256.toUpperCase()}  ${resultsArtifact.artifact.split('/').at(-1)}`,
]
const sumsPath = join(output, 'SHA256SUMS.txt')
const prior = existsSync(sumsPath) ? readFileSync(sumsPath, 'utf8').split(/\r?\n/).filter(Boolean) : []
const names = new Set(checksumLines.map(line => line.split(/\s{2,}/).at(-1)))
const merged = prior.filter(line => !names.has(line.split(/\s{2,}/).at(-1))).concat(checksumLines)
writeFileSync(sumsPath, merged.join('\n') + '\n')
writeFileSync(join(output, 'LATEST.json'), JSON.stringify({
  schema: 'saker.desktop-latest/1',
  version,
  buildId,
  builtAt,
  zip: zip.split(/[\\/]/).at(-1),
  zipSha256,
  checksum: checksumName,
  manifestSha256,
  rootArtifact: rootArtifact.artifact.split('/').at(-1),
  rootSha256: rootArtifact.sha256,
  resultsArtifact: resultsArtifact.artifact.split('/').at(-1),
  resultsSha256: resultsArtifact.sha256,
}, null, 2) + '\n')
console.log(JSON.stringify({ version, buildId, manifestSha256, zipSha256, checksum: checksumName, packages: manifest.length, directory: payload, zip }, null, 2))
