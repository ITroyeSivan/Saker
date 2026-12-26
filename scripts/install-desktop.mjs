#!/usr/bin/env node
// Desktop package operations belong to the signed application's bundled CLI.
// This orchestrator reads artifacts and verifies the result; it never edits a profile.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { preserveDesktopArtifact } from './lib/desktop-artifacts.mjs'
import { backupDesktopProfile, dataPathsFor } from './lib/desktop-backup.mjs'
import { assertHostNode, assertSupportedHost } from './lib/host-compat.mjs'
import {
  finishDesktopInstallTransaction, prepareDesktopInstallTransaction, readInterruptedInstallTransaction,
  recoverInterruptedDesktopInstall, rollbackDesktopInstall,
} from './lib/desktop-rollback.mjs'
import { inspectPhysicalDesktopShortcut, preflightDesktopShortcut } from './lib/desktop-shortcut.mjs'
import { shouldRefreshDailyShortcut } from './lib/desktop-shortcut-policy.mjs'
import { productPluginDirectories, retireInstalledPlugins } from './lib/product-plugins.mjs'
import { assertOfflineDependencyClosure } from './lib/offline-closure.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const directoryIndex = argv.indexOf('--desktop-dir')
const directory = directoryIndex < 0 ? process.env.DSH_DESKTOP_DIR : argv[directoryIndex + 1]
const profileIndex = argv.indexOf('--profile')
const profileName = profileIndex < 0 ? 'desktop' : String(argv[profileIndex + 1] || '').trim()
const checkOnly = argv.includes('--check')
const refreshRequested = argv.includes('--refresh-shortcut')
const backupData = argv.includes('--backup-data')
const offline = argv.includes('--offline')
const skipBackup = argv.includes('--no-backup')
const backupIndex = argv.indexOf('--backup-dir')
const backupRoot = backupIndex < 0 ? undefined : resolve(argv[backupIndex + 1])
const known = new Set(['--check', '--desktop-dir', '--profile', '--refresh-shortcut', '--backup-data', '--no-backup', '--backup-dir', '--offline'])
for (let i = 0; i < argv.length; i++) {
  if (!known.has(argv[i])) throw new Error(`Unknown argument: ${argv[i]}`)
  if (argv[i] === '--desktop-dir') i++
  if (argv[i] === '--profile') i++
  if (argv[i] === '--backup-dir') i++
}
if (!directory || directory.startsWith('--') || !profileName) {
  console.error('Usage: node scripts/install-desktop.mjs --desktop-dir "C:/path/to/DeepSeek Harness" [--profile desktop|web] [--check] [--offline]')
  process.exit(1)
}
if (!/^[a-zA-Z0-9_-]+$/.test(profileName)) throw new Error(`Invalid Desktop profile name: ${profileName}`)
if (process.platform !== 'win32') throw new Error('This installer currently supports the verified Windows desktop runtime only.')
if (process.arch !== 'x64') throw new Error(`This installer currently supports the verified Windows x64 desktop runtime only; detected ${process.arch}.`)
const desktop = resolve(directory)
const executable = join(desktop, 'DeepSeek Harness.exe')
const dshCommand = join(desktop, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
if (!existsSync(executable) || !existsSync(dshCommand)) {
  throw new Error('Select the official Desktop installation directory containing its executable and bundled dsh command.')
}
const home = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
const artifactHome = resolve(home, 'saker-desktop-artifacts', profileName)
if (!artifactHome.startsWith(resolve(home) + sep)) throw new Error('Persistent artifact directory escapes DSH_HOME')

// Query process ownership by full executable path. Do not kill or guess by process name.
const processQuery = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${executable.replaceAll("'", "''")}' -and $_.ProcessId -ne ${process.pid} } | Select-Object ProcessId | ConvertTo-Json -Compress`
const inspect = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(processQuery, 'utf16le').toString('base64')],
  { encoding: 'utf8', env: process.env, windowsHide: true })
if (inspect.error || inspect.status !== 0) throw new Error('Cannot verify that Desktop has fully quit; no package operation was run.')
const running = inspect.stdout.trim() ? JSON.parse(inspect.stdout) : []
if ((Array.isArray(running) ? running : [running]).length) throw new Error('Fully quit this Desktop installation before managing plugins; no package operation was run.')

function invoke(args) {
  // 官方 Desktop 自带 dsh.cmd 是跨 0.2.0/0.2.1 的稳定入口；
  // 直接拼 app.asar 内部 cli.js 在新版上不再可靠。
  const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', dshCommand, ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, DSH_HOME: home, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' },
  })
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.error || result.status !== 0) throw result.error || new Error(`Official desktop command failed (${result.status}); see its diagnostics above.`)
  return result.stdout.trim()
}
const version = invoke(['--version'])
assertSupportedHost(version)
// Tests replace the executable with a text fixture. They may provide the
// runtime value explicitly; a real installation always probes the binary.
let embeddedNode = String(process.env.SAKER_EMBEDDED_NODE_VERSION || '').trim()
if (!embeddedNode) {
  const runtimeProbe = spawnSync(executable, ['-e', 'process.stdout.write(process.versions.node)'], {
    cwd: root, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' },
  })
  if (runtimeProbe.error || runtimeProbe.status !== 0 || !runtimeProbe.stdout.trim()) {
    throw new Error('Cannot read the Node runtime embedded in this Desktop build; no package operation was run.')
  }
  embeddedNode = runtimeProbe.stdout.trim()
}
const hostRuntime = assertHostNode(version, embeddedNode)
console.log(`Desktop ${version}: embedded Node ${embeddedNode} (${hostRuntime.label})`)
// 默认管理 desktop profile；0.2.1 的桌面运行时会合并 web profile，
// 因此迁移时也可显式传 --profile web 清理旧退役包。
const manifestPath = join(home, 'profiles', profileName, 'package.json')
if (!existsSync(manifestPath)) throw new Error(`Open Desktop once to initialize its ${profileName} profile, then fully quit it before installing.`)
const previousManifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const refreshPolicy = profileName === 'desktop'
  ? shouldRefreshDailyShortcut({ home })
  : { refresh: false, home, dailyHome: home }
if (refreshPolicy.refresh) {
  const plan = preflightDesktopShortcut({ desktopDirectory: desktop, home })
  const previousExecutable = plan.previousDesktopDirectory
    ? join(plan.previousDesktopDirectory, 'DeepSeek Harness.exe')
    : ''
  for (const executablePath of new Set([plan.executablePath, previousExecutable].filter(Boolean))) {
    const query = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${executablePath.replaceAll("'", "''")}' -and $_.ProcessId -ne ${process.pid} } | Select-Object ProcessId | ConvertTo-Json -Compress`
    const inspected = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(query, 'utf16le').toString('base64')],
      { encoding: 'utf8', env: process.env, windowsHide: true })
    if (inspected.error || inspected.status !== 0) throw new Error('Cannot verify that the daily Desktop has fully quit; no package operation was run.')
    const rows = inspected.stdout.trim() ? JSON.parse(inspected.stdout) : []
    if ((Array.isArray(rows) ? rows : [rows]).length) {
      throw new Error(`Fully quit the daily Desktop at ${executablePath} before managing plugins; no package operation was run.`)
    }
  }
}
const directories = productPluginDirectories(root)
if (directories.length + 1 !== 11) throw new Error(`Expected exactly 11 product packages, found ${directories.length + 1}.`)
const packages = [root, ...directories.map(name => join(root, 'plugins', name))].map(dir => {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const filename = `${pkg.name.replace(/^@/, '').replaceAll('/', '-')}-${pkg.version}.tgz`
  const artifact = join(dir, filename)
  if (!existsSync(artifact)) throw new Error(`Missing ${artifact}; run node scripts/pack-all.mjs first.`)
  return { name: pkg.name, version: pkg.version, artifact, dir, files: pkg.files ?? [], dependencies: pkg.dependencies ?? {} }
})
if (offline) {
  const closure = assertOfflineDependencyClosure(packages)
  console.log('Offline dependency closure verified: ' + packages.length + ' packages, 0 external runtime downloads.')
}
const rootVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const packagedRelease = join(root, 'dist', 'releases', `Saker-${rootVersion}-desktop`)
// Installing directly from the repository still has to report the same build
// identity as the packaged release. pack-desktop-release owns those two files;
// fall back to the verified release directory instead of leaving stale or
// partial identity behind in the profile.
const releaseManifestPath = existsSync(join(root, 'packages.json'))
  ? join(root, 'packages.json')
  : join(packagedRelease, 'packages.json')
let releaseManifest
if (existsSync(releaseManifestPath)) {
  releaseManifest = JSON.parse(readFileSync(releaseManifestPath, 'utf8'))
  if (!Array.isArray(releaseManifest) || releaseManifest.length !== packages.length) {
    throw new Error(`Release manifest must contain exactly ${packages.length} packages.`)
  }
  const expectedNames = new Set(releaseManifest.map(item => `${item.name}@${item.version}`))
  const actualNames = new Set(packages.map(pkg => `${pkg.name}@${pkg.version}`))
  if (expectedNames.size !== packages.length || actualNames.size !== packages.length
    || [...expectedNames].some(name => !actualNames.has(name))) {
    throw new Error('Release manifest and packaged directories do not contain the same 11 name/version pairs.')
  }
  for (const pkg of packages) {
    const expected = releaseManifest.find(item => item.name === pkg.name && item.version === pkg.version)
    if (!expected) throw new Error(`Release manifest is missing ${pkg.name}@${pkg.version}`)
    const artifactRelative = relative(root, pkg.artifact).replaceAll('\\', '/')
    if (expected.artifact !== artifactRelative) {
      throw new Error(`Release manifest artifact path changed for ${pkg.name}: ${expected.artifact} != ${artifactRelative}`)
    }
    const actual = createHash('sha256').update(readFileSync(pkg.artifact)).digest('hex')
    if (actual !== expected.sha256) throw new Error(`Release artifact digest mismatch: ${pkg.name}@${pkg.version}`)
  }
} else {
  releaseManifest = packages.map(pkg => ({
    name: pkg.name,
    version: pkg.version,
    artifact: relative(root, pkg.artifact).replaceAll('\\', '/'),
    sha256: createHash('sha256').update(readFileSync(pkg.artifact)).digest('hex'),
  }))
}
const releaseManifestSha256 = createHash('sha256').update(JSON.stringify(releaseManifest)).digest('hex')
const interrupted = readInterruptedInstallTransaction(home, profileName)
if (interrupted) {
  if (checkOnly) throw new Error('A previous package transaction was interrupted; run the installer without --check to restore its snapshot.')
  const restored = recoverInterruptedDesktopInstall({ home, profileName })
  console.error(`Recovered an interrupted package transaction from ${restored.directory}.`)
}
console.log(`Desktop ${version}: ${packages.length} packages; profile ${manifestPath}`)
if (checkOnly) {
  for (const pkg of packages) console.log(`${pkg.name}@${pkg.version}`)
  process.exit(0)
}
// One official transaction avoids loading a partially assembled root bundle.
// A changed tarball gets a different immutable file: dependency. Same-version
// re-add and even --force otherwise reuse pnpm's previous local tarball snapshot.
const outputDirectory = artifactHome
const artifacts = packages.map(pkg => preserveDesktopArtifact(pkg.artifact, outputDirectory))
// 更新前备份（v6 第 13 节）：先把配置/MCP/匹配构建留档，再动任何包。
// The snapshot is now the transaction itself. Skipping it would make it
// impossible to restore a profile after the first official package command.
if (skipBackup) throw new Error('--no-backup is no longer supported: install failure rollback requires the pre-update snapshot.')
const backup = backupDesktopProfile({ home, includeData: backupData, profileName, dataPaths: dataPathsFor(profileName), backupRoot })
console.log(`Pre-update backup: ${backup.directory}`
  + `（配置 ${backup.record.files.length} 个文件；数据登记 ${backup.record.data.filter(entry => entry.present).length} 处`
  + `${backupData ? '，已整体复制' : '，未整体复制'}）`)
let stage = 'package-remove'
let transaction
let manifest
try {
  stage = 'prepare-transaction'
  transaction = prepareDesktopInstallTransaction({ directory: backup.directory, profileName })
  stage = 'package-remove'
  const retired = retireInstalledPlugins(manifestPath, invoke, profileName)
  if (retired.length) console.log('Retired plugin packages removed: ' + retired.join(', '))
  stage = 'package-add'
  invoke(['plugin', '--profile', profileName, 'add', ...artifacts.map(artifact => `file:${artifact.replaceAll('\\', '/')}`),
    ...(offline ? ['--offline'] : [])])
  stage = 'installed-byte-verification'
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
} catch (error) {
  console.error(`Desktop package transaction failed during ${stage}: ${error.message}`)
  if (!transaction) throw error
  try {
    const rollback = rollbackDesktopInstall({ directory: backup.directory, profileName, invoke, transaction })
    console.error(`Restored the pre-update profile and dependency tree from ${rollback.directory}.`)
  } catch (rollbackError) {
    console.error(`Rollback is incomplete: ${rollbackError.message}`)
    const combined = new Error(`${error.message}; rollback is incomplete: ${rollbackError.message}`)
    combined.cause = error
    combined.rollbackError = rollbackError
    combined.backup = backup.directory
    throw combined
  }
  throw error
}
function verifyTree(source, destination) {
  if (!existsSync(source)) throw new Error(`Release package is missing declared file: ${source}`)
  if (statSync(source).isDirectory()) {
    for (const name of readdirSync(source)) verifyTree(join(source, name), join(destination, name))
    return
  }
  if (!existsSync(destination) || !statSync(destination).isFile()) throw new Error(`Installed file is missing: ${destination}`)
  const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
  if (hash(source) !== hash(destination)) throw new Error(`Installed bytes differ from source: ${destination}; rebuild the artifacts before retrying.`)
}
try {
  const enabledBundles = new Set(manifest.dsh?.profile?.bundles ?? [])
  const previousBundles = new Set(previousManifest.dsh?.profile?.bundles ?? [])
  for (const pkg of packages) {
    const installedDir = join(dirname(manifestPath), 'node_modules', pkg.name)
    const installed = JSON.parse(readFileSync(join(installedDir, 'package.json'), 'utf8'))
    if (installed.version !== pkg.version || !manifest.dependencies?.[pkg.name]) throw new Error(`Installation verification failed for ${pkg.name}.`)
    for (const entry of pkg.files) {
      if (entry.includes('*') || entry.includes('..') || entry.startsWith('/')) throw new Error(`Unsupported package file selection: ${entry}`)
      verifyTree(join(pkg.dir, entry), join(installedDir, entry))
    }
    // Official operations preserve a previously disabled plugin. Do not silently enable it.
    if (!enabledBundles.has(pkg.name)) {
      const intentionallyDisabled = Object.hasOwn(previousManifest.dependencies ?? {}, pkg.name)
        && !previousBundles.has(pkg.name)
      if (!intentionallyDisabled) throw new Error(`Installed package was not enabled: ${pkg.name}`)
      console.log(`Disabled selection preserved: ${pkg.name}; enable it in Desktop's Plugins page when needed.`)
    }
  }
  const productNames = new Set(packages.map(pkg => pkg.name))
  const installedProductNames = Object.keys(manifest.dependencies ?? {})
    .filter(name => name === 'dsh-saker' || name.startsWith('@dsh-external/'))
  if (installedProductNames.length !== productNames.size
    || installedProductNames.some(name => !productNames.has(name))) {
    throw new Error('Profile product dependency set is not exactly the release package set')
  }
  for (const pkg of packages) {
    const spec = manifest.dependencies?.[pkg.name]
    if (typeof spec !== 'string' || !spec.startsWith('file:')) throw new Error(`Profile dependency is not a local package: ${pkg.name}`)
    const target = resolve(dirname(manifestPath), spec.slice(5))
    if (!existsSync(target) || !statSync(target).isFile()) throw new Error(`Profile package is missing: ${pkg.name}`)
    const digest = createHash('sha256').update(readFileSync(target)).digest('hex')
    const expected = packages.find(item => item.name === pkg.name)
    const sourceDigest = createHash('sha256').update(readFileSync(expected.artifact)).digest('hex')
    if (digest !== sourceDigest) throw new Error(`Profile package digest differs from release input: ${pkg.name}`)
  }
  const lockPath = join(dirname(manifestPath), 'pnpm-lock.yaml')
  if (!existsSync(lockPath)) throw new Error('Installed profile has no pnpm lockfile')
  const lock = readFileSync(lockPath, 'utf8')
  for (const pkg of packages) {
    const expectedName = basename(artifacts[packages.indexOf(pkg)])
    if (!lock.includes(expectedName)) throw new Error(`Lockfile does not reference installed package: ${pkg.name}`)
  }
  const buildInfoPath = existsSync(join(root, 'build-info.json'))
    ? join(root, 'build-info.json')
    : join(packagedRelease, 'build-info.json')
  const buildInfo = existsSync(buildInfoPath)
    ? JSON.parse(readFileSync(buildInfoPath, 'utf8'))
    : {
        schema: 'saker.desktop-build/1', name: 'Saker Desktop', version: packages[0].version,
        buildId: releaseManifestSha256.slice(0, 12), builtAt: new Date().toISOString(),
        packageCount: packages.length, manifestSha256: releaseManifestSha256,
      }
  if (buildInfo.packageCount !== packages.length
    || buildInfo.manifestSha256 !== releaseManifestSha256
    || buildInfo.buildId !== releaseManifestSha256.slice(0, 12)
    || buildInfo.version !== packages[0].version) {
    throw new Error('Release build-info does not match the verified package manifest')
  }
  writeFileSync(join(artifactHome, 'packages.json'), JSON.stringify(releaseManifest, null, 2) + '\n')
  writeFileSync(join(artifactHome, 'build-info.json'), JSON.stringify(buildInfo, null, 2) + '\n')
  writeFileSync(join(artifactHome, 'installed.json'), JSON.stringify({
    schema: 'saker.desktop-installed/1',
    profileName,
    hostVersion: version,
    version: buildInfo.version,
    buildId: buildInfo.buildId,
    packageCount: packages.length,
    installedAt: new Date().toISOString(),
  }, null, 2) + '\n')
} catch (error) {
  console.error(`Desktop package transaction failed during ${stage}: ${error.message}`)
  if (!transaction) throw error
  try {
    const rollback = rollbackDesktopInstall({ directory: backup.directory, profileName, invoke, transaction })
    console.error(`Restored the pre-update profile and dependency tree from ${rollback.directory}.`)
  } catch (rollbackError) {
    console.error(`Rollback is incomplete: ${rollbackError.message}`)
    const combined = new Error(`${error.message}; rollback is incomplete: ${rollbackError.message}`)
    combined.cause = error
    combined.rollbackError = rollbackError
    combined.backup = backup.directory
    throw combined
  }
  throw error
}
finishDesktopInstallTransaction(transaction)
// The pre-update snapshot is only needed until byte verification succeeds.
// Keeping successful installs in the profile's backup directory accumulated
// tens of gigabytes; failures still retain the snapshot for rollback.
rmSync(backup.directory, { recursive: true, force: true })
console.log('Pre-update transaction snapshot removed after successful verification.')
console.log('Desktop plugin installation verified. Reopen Desktop to load the updated packages.')
// 隔离 home 安装（验证用）绝不能改物理桌面，即使调用者传了
// --refresh-shortcut；日常入口只能由日常 DSH_HOME 刷新。
if (profileName !== 'desktop') {
  console.log(`Daily Desktop shortcut preserved while updating the ${profileName} profile.`)
} else if (!refreshPolicy.refresh) {
  console.log(`Daily shortcut left unchanged: installed into ${refreshPolicy.home}, not the daily home ${refreshPolicy.dailyHome}.`
    + (refreshRequested ? ' --refresh-shortcut cannot retarget the physical Desktop from an isolated home.' : ''))
} else {
  const legacy = inspectPhysicalDesktopShortcut()
  if (legacy.shortcutExists) {
    rmSync(legacy.shortcutPath, { force: true })
    console.log(`Legacy Saker shortcut removed: ${legacy.shortcutPath}`)
  }
  console.log('Official DeepSeek Harness shortcut remains the only daily desktop entry; no Saker shortcut was created.')
}
