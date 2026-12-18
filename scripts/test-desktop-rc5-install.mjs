import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { backupDesktopProfile } from './lib/desktop-backup.mjs'
import { prepareDesktopInstallTransaction, recoverInterruptedDesktopInstall } from './lib/desktop-rollback.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const boundary = resolve(root, '..', '_ref', 'tmp')
const fixture = mkdtempSync(join(boundary, 'desktop-rc5-install-'))
const home = join(fixture, 'home')
const desktop = join(fixture, 'desktop')
const profile = join(home, 'profiles', 'desktop')
const products = [
  ['dsh-saker', '0.9.48'],
  ['@dsh-external/dsh-hunter', '1.6.3'],
  ['@dsh-external/dsh-mcp-studio', '1.2.16'],
  ['@dsh-external/dsh-mode-group', '1.1.10'],
  ['@dsh-external/dsh-redteam-results', '1.4.48'],
  ['@dsh-external/dsh-scanner-tools', '1.2.6'],
  ['@dsh-external/dsh-sec-config', '1.3.40'],
  ['@dsh-external/dsh-semgrep-audit', '1.0.13'],
  ['@dsh-external/dsh-skill-browse', '1.1.19'],
  ['@dsh-external/dsh-tool-scope', '0.3.10'],
  ['@dsh-external/dsh-trace-vault', '0.3.12'],
]
const retired = '@dsh-external/dsh-refusal-guard'
const disabled = '@dsh-external/dsh-trace-vault'
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
let failures = 0
const test = (name, fn) => {
  try { fn(); console.log('ok   ' + name) }
  catch (error) { failures += 1; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) }
}
const run = (extraEnv = {}, args = []) => spawnSync(process.execPath, [join(fixture, 'scripts', 'install-desktop.mjs'),
  '--desktop-dir', desktop, ...args], {
  cwd: fixture, encoding: 'utf8', timeout: 30000,
  env: { ...process.env, DSH_HOME: home, TEMP: boundary, TMP: boundary, TMPDIR: boundary,
    SAKER_EMBEDDED_NODE_VERSION: extraEnv.TEST_EMBEDDED_NODE || '24.20.0',
    TEST_PACKAGES: join(fixture, 'packages.json'), TEST_PROFILE: profile, TEST_DISABLED: disabled, ...extraEnv },
})

try {
  for (const dir of ['scripts/lib', 'plugins']) mkdirSync(join(fixture, dir), { recursive: true })
  for (const rel of ['scripts/install-desktop.mjs', 'scripts/lib/product-plugins.mjs', 'scripts/lib/desktop-artifacts.mjs',
    'scripts/lib/desktop-backup.mjs', 'scripts/lib/desktop-rollback.mjs', 'scripts/lib/desktop-shortcut.mjs',
    'scripts/lib/desktop-shortcut-policy.mjs', 'scripts/lib/desktop-process.mjs', 'scripts/lib/host-compat.mjs',
    'scripts/lib/offline-closure.mjs']) {
    mkdirSync(dirname(join(fixture, rel)), { recursive: true })
    cpSync(join(root, rel), join(fixture, rel))
  }
  const manifest = []
  const writePackage = (directory, name, version) => {
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version, files: [] }, null, 2) + '\n')
    const filename = `${name.replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`
    writeFileSync(join(directory, filename), `${name}@${version}\n`)
    manifest.push({ name, version, artifact: directory === fixture ? filename : `plugins/${directory.split(/[\\/]/).at(-1)}/${filename}`,
      sha256: sha(join(directory, filename)) })
  }
  writePackage(fixture, ...products[0])
  for (const [name, version] of products.slice(1)) {
    const dir = join(fixture, 'plugins', name.split('/').at(-1))
    writePackage(dir, name, version)
  }
  writeFileSync(join(fixture, 'packages.json'), JSON.stringify(manifest, null, 2) + '\n')

  mkdirSync(join(desktop, 'resources', 'runtime', 'cli', 'bin'), { recursive: true })
  writeFileSync(join(desktop, 'DeepSeek Harness.exe'), 'fixture executable')
  writeFileSync(join(desktop, 'resources', 'runtime', 'cli', 'bin', 'fake-cli.mjs'), `
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
const args = process.argv.slice(2)
const profile = process.env.TEST_PROFILE
const manifestPath = join(profile, 'package.json')
const read = () => JSON.parse(readFileSync(manifestPath, 'utf8'))
const save = value => writeFileSync(manifestPath, JSON.stringify(value, null, 2) + '\\n')
if (args[0] === '--version') { console.log(process.env.TEST_VERSION || '0.2.2-rc.5'); process.exit(0) }
const command = args.includes('remove') ? 'remove' : args.includes('add') ? 'add' : args.includes('install') ? 'install' : ''
if (command === 'remove') {
  const value = read()
  const names = new Set(args.slice(args.indexOf('remove') + 1))
  for (const name of names) {
    delete value.dependencies?.[name]
    rmSync(join(profile, 'node_modules', ...name.split('/')), { recursive: true, force: true })
  }
  value.dsh.profile.bundles = (value.dsh.profile.bundles || []).filter(name => !names.has(name))
  save(value)
  process.exit(0)
}
if (command === 'add') {
  const value = read()
  const packages = JSON.parse(readFileSync(process.env.TEST_PACKAGES, 'utf8'))
  const files = args.slice(args.indexOf('add') + 1)
  for (const file of files) {
    const found = packages.find(item => file.includes(basename(item.artifact, '.tgz')))
    if (!found) continue
    value.dependencies ||= {}
    value.dependencies[found.name] = file
    value.dsh.profile.bundles ||= []
    if (found.name !== process.env.TEST_DISABLED && !value.dsh.profile.bundles.includes(found.name))
      value.dsh.profile.bundles.push(found.name)
    const target = join(profile, 'node_modules', ...found.name.split('/'))
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'package.json'), JSON.stringify({ name: found.name, version: found.version }))
    writeFileSync(join(target, 'build-marker.txt'), 'new')
  }
  save(value)
  writeFileSync(join(profile, 'pnpm-lock.yaml'), files.map(file => basename(file)).join('\\n') + '\\n')
  if (process.env.FAIL_ADD === '1') { console.error('simulated add failure'); process.exit(1) }
  if (process.env.FAULT_MANIFEST === 'missing') rmSync(manifestPath, { force: true })
  if (process.env.FAULT_MANIFEST === 'corrupt') writeFileSync(manifestPath, '{"broken":')
  process.exit(0)
}
if (command === 'install') {
  const value = read()
  for (const [name, spec] of Object.entries(value.dependencies || {})) {
    if (!spec.startsWith('file:')) continue
    const target = join(profile, 'node_modules', ...name.split('/'))
    mkdirSync(target, { recursive: true })
    const version = existsSync(spec.slice(5)) ? 'old' : 'missing'
    writeFileSync(join(target, 'package.json'), JSON.stringify({ name, version }))
    writeFileSync(join(target, 'build-marker.txt'), 'old')
  }
  process.exit(0)
}
console.error('unexpected fake CLI arguments: ' + args.join(' '))
process.exit(2)
`)
  writeFileSync(join(desktop, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
    `@node "%~dp0fake-cli.mjs" %*\r\n`)

  mkdirSync(join(home, 'saker-desktop-artifacts', 'desktop'), { recursive: true })
  mkdirSync(profile, { recursive: true })
  const oldDependencies = {}
  for (const [name, version] of [...products, [retired, '1.0.4']]) {
    const body = `${name}@${version}\n`
    const digest = createHash('sha256').update(body).digest('hex')
    const filename = `${name.replace(/^@/, '').replaceAll('/', '-')}-${version}-${digest}.tgz`
    const target = join(home, 'saker-desktop-artifacts', 'desktop', filename)
    writeFileSync(target, body)
    oldDependencies[name] = 'file:' + target.replaceAll('\\', '/')
    const installed = join(profile, 'node_modules', ...name.split('/'))
    mkdirSync(installed, { recursive: true })
    writeFileSync(join(installed, 'package.json'), JSON.stringify({ name, version }))
    writeFileSync(join(installed, 'build-marker.txt'), 'old')
  }
  const oldManifest = {
    name: 'dsh-profile-desktop', private: true, dependencies: oldDependencies,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', ...products.map(([name]) => name)
      .filter(name => name !== disabled), retired] } },
  }
  const oldManifestText = JSON.stringify(oldManifest, null, 2) + '\n'
  writeFileSync(join(profile, 'package.json'), oldManifestText)
  writeFileSync(join(profile, 'pnpm-lock.yaml'), 'old-lock\n')
  writeFileSync(join(profile, 'cordis.patch.yml'), 'mcp:\n  fixture: true\n')

  test('the candidate installer accepts only the exact rc.5 runtime and check mode writes nothing', () => {
    const result = run({}, ['--check'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /Desktop 0\.2\.2-rc\.5: 11 packages/)
    assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), oldManifestText)
    assert.equal(readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8'), 'old-lock\n')
  })

  test('a future runtime remains outside the allow-list and performs no package operation', () => {
    const result = run({ TEST_VERSION: '0.2.2-rc.6' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /0\.2\.2-rc\.6 尚未列入已验证宿主清单/)
    assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), oldManifestText)
  })

  test('final 0.3.0 is not treated as the verified 0.3.0-rc.1', () => {
    const result = run({ TEST_VERSION: '0.3.0', TEST_EMBEDDED_NODE: '24.22.3' }, ['--check'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /0\.3\.0 尚未列入已验证宿主清单/)
    assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), oldManifestText)
  })

  test('0.3.0-rc.1 check accepts the embedded 24.22.3 runtime', () => {
    const result = run({ TEST_VERSION: '0.3.0-rc.1', TEST_EMBEDDED_NODE: '24.22.3' }, ['--check'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /Desktop 0\.3\.0-rc\.1: 11 packages/)
    assert.match(result.stdout, /embedded Node 24\.22\.3/)
    assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), oldManifestText)
  })

  test('0.3.0-rc.2 check accepts the embedded 24.22.3 runtime after authorized desktop acceptance', () => {
    const result = run({ TEST_VERSION: '0.3.0-rc.2', TEST_EMBEDDED_NODE: '24.22.3' }, ['--check'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /Desktop 0\.3\.0-rc\.2: 11 packages/)
    assert.match(result.stdout, /embedded Node 24\.22\.3/)
    assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), oldManifestText)
  })

  test('0.3.0-rc.4 check accepts the embedded 24.22.3 runtime', () => {
    const result = run({ TEST_VERSION: '0.3.0-rc.4', TEST_EMBEDDED_NODE: '24.22.3' }, ['--check'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /Desktop 0\.3\.0-rc\.4: 11 packages/)
    assert.match(result.stdout, /embedded Node 24\.22\.3/)
    assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), oldManifestText)
  })

  test('a non-x64 host architecture is rejected before touching the profile', () => {
    const preload = join(fixture, 'force-arm64.mjs')
    writeFileSync(preload, "Object.defineProperty(process, 'arch', { value: 'arm64' })\n")
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, join(fixture, 'scripts', 'install-desktop.mjs'),
      '--desktop-dir', desktop, '--check'], {
      cwd: fixture, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, DSH_HOME: home, TEMP: boundary, TMP: boundary, TMPDIR: boundary,
        SAKER_EMBEDDED_NODE_VERSION: '24.22.3', TEST_PACKAGES: join(fixture, 'packages.json'),
        TEST_PROFILE: profile, TEST_DISABLED: disabled, TEST_VERSION: '0.3.0-rc.2' },
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Windows x64/)
    assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), oldManifestText)
    assert.equal(readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8'), 'old-lock\n')
  })

  test('0.3.0-rc.1 refuses an embedded Node below 24.22.3 without touching the profile', () => {
    const result = run({ TEST_VERSION: '0.3.0-rc.1', TEST_EMBEDDED_NODE: '24.20.0' })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /低于 24\.22\.3/)
    assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), oldManifestText)
    assert.equal(readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8'), 'old-lock\n')
  })

  test('remove succeeded + add failed restores the whole pre-update bundle, including the retired package', () => {
    const result = run({ FAIL_ADD: '1' })
    assert.notEqual(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stderr, /Restored the pre-update profile and dependency tree/)
    assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), oldManifestText)
    assert.equal(readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8'), 'old-lock\n')
    assert.equal(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8'), 'mcp:\n  fixture: true\n')
    assert.equal(readFileSync(join(profile, 'node_modules', '@dsh-external', 'dsh-refusal-guard', 'build-marker.txt'), 'utf8'), 'old')
    assert.equal(readFileSync(join(profile, 'node_modules', '@dsh-external', 'dsh-trace-vault', 'build-marker.txt'), 'utf8'), 'old')
    assert.equal(existsSync(join(profile, 'node_modules', 'dsh-saker', 'build-marker.txt')), true)
  })

  for (const mode of ['missing', 'corrupt']) {
    test(`manifest ${mode} after package add enters transaction recovery`, () => {
      const result = run({ FAULT_MANIFEST: mode })
      assert.notEqual(result.status, 0, result.stdout + result.stderr)
      assert.match(result.stderr, /Desktop package transaction failed during installed-byte-verification/)
      assert.match(result.stderr, /Restored the pre-update profile and dependency tree/)
      assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), oldManifestText)
      assert.equal(readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8'), 'old-lock\n')
      assert.equal(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8'), 'mcp:\n  fixture: true\n')
      assert.equal(readFileSync(join(profile, 'node_modules', '@dsh-external', 'dsh-trace-vault', 'build-marker.txt'), 'utf8'), 'old')
    })
  }

  test('a successful rc.5 install preserves a previously disabled package selection', () => {
    const result = run()
    assert.equal(result.status, 0, result.stdout + result.stderr)
    const value = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
    assert.equal(Object.keys(value.dependencies).length, 11)
    assert.equal(value.dsh.profile.bundles.includes(disabled), false)
    for (const [name, version] of products) {
      assert.equal(JSON.parse(readFileSync(join(profile, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')).version, version)
    }
    assert.equal(existsSync(join(profile, 'node_modules', retired.split('/')[0], retired.split('/')[1])), false)
    assert.match(result.stdout, new RegExp('Disabled selection preserved: ' + disabled.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  })

  test('an interrupted transaction restores its exact stashed dependency tree and archives the failed one', () => {
    const interruptedHome = join(fixture, 'interrupted-home')
    const interruptedProfile = join(interruptedHome, 'profiles', 'desktop')
    const installed = join(interruptedProfile, 'node_modules', 'dsh-saker')
    mkdirSync(installed, { recursive: true })
    writeFileSync(join(interruptedProfile, 'package.json'), JSON.stringify({
      private: true,
      dependencies: { 'dsh-saker': 'file:' + join(interruptedHome, 'old-saker.tgz').replaceAll('\\', '/') },
      dsh: { profile: { bundles: ['dsh-saker'] } },
    }, null, 2) + '\n')
    writeFileSync(join(interruptedProfile, 'pnpm-lock.yaml'), 'old-interrupted-lock\n')
    writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: 'dsh-saker', version: '0.9.41' }))
    writeFileSync(join(interruptedHome, 'old-saker.tgz'), 'old bytes')
    const backup = backupDesktopProfile({ home: interruptedHome, profileName: 'desktop', now: 1_760_000_100_000 })
    const transaction = prepareDesktopInstallTransaction({ directory: backup.directory, profileName: 'desktop' })
    mkdirSync(join(interruptedProfile, 'node_modules', 'dsh-saker'), { recursive: true })
    writeFileSync(join(interruptedProfile, 'node_modules', 'dsh-saker', 'package.json'),
      JSON.stringify({ name: 'dsh-saker', version: '0.9.48' }))
    writeFileSync(join(interruptedProfile, 'package.json'), JSON.stringify({ dependencies: { 'dsh-saker': 'file:new.tgz' } }))
    const recovered = recoverInterruptedDesktopInstall({ home: interruptedHome, profileName: 'desktop' })
    assert.equal(recovered.via, 'stashed-tree')
    assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).version, '0.9.41')
    assert.equal(readFileSync(join(interruptedProfile, 'pnpm-lock.yaml'), 'utf8'), 'old-interrupted-lock\n')
    assert.deepEqual(JSON.parse(readFileSync(join(interruptedProfile, 'package.json'), 'utf8')).dsh.profile.bundles, ['dsh-saker'])
    assert.equal(existsSync(join(interruptedProfile, '.saker-install-failed-node_modules', 'dsh-saker', 'package.json')), true)
    assert.equal(existsSync(transaction.directory), false)
  })

  test('a crash before the dependency move keeps the existing tree and clears the empty transaction', () => {
    const earlyHome = join(fixture, 'early-interrupted-home')
    const earlyProfile = join(earlyHome, 'profiles', 'desktop')
    const installed = join(earlyProfile, 'node_modules', 'dsh-saker')
    mkdirSync(installed, { recursive: true })
    writeFileSync(join(installed, 'package.json'), JSON.stringify({ name: 'dsh-saker', version: '0.9.42' }))
    writeFileSync(join(earlyProfile, 'package.json'), JSON.stringify({
      private: true,
      dependencies: { 'dsh-saker': 'file:old.tgz' },
      dsh: { profile: { bundles: ['dsh-saker'] } },
    }))
    const transactionDirectory = join(earlyProfile, '.saker-install-transaction')
    mkdirSync(transactionDirectory, { recursive: true })
    writeFileSync(join(transactionDirectory, 'transaction.json.tmp'), '{"partial":')
    const recovered = recoverInterruptedDesktopInstall({ home: earlyHome, profileName: 'desktop' })
    assert.equal(recovered.via, 'unstarted-transaction')
    assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).version, '0.9.42')
    assert.equal(existsSync(transactionDirectory), false)
  })
} finally {
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
}

console.log(failures ? `${failures} rc.5 installer checks failed` : 'rc.5 installer transaction checks passed')
process.exitCode = failures ? 1 : 0
