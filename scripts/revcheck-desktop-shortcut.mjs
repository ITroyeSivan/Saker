import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const boundary = resolve(root, '..', '_ref', 'tmp')
mkdirSync(boundary, { recursive: true })
const files = {
  shortcut: join(root, 'scripts', 'lib', 'desktop-shortcut.mjs'),
  policy: join(root, 'scripts', 'lib', 'desktop-shortcut-policy.mjs'),
  installer: join(root, 'scripts', 'install-desktop.mjs'),
  update: join(root, 'scripts', 'update-desktop-shortcut.mjs'),
  restore: join(root, 'scripts', 'restore-desktop.mjs'),
  suite: join(root, 'scripts', 'test-desktop-shortcut.mjs'),
}
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const before = Object.fromEntries(Object.entries(files).map(([name, file]) => [name, hash(file)]))

const installer = readFileSync(files.installer, 'utf8')
assert.match(installer, /shouldRefreshDailyShortcut\(\{ home \}\)/, 'installer must use the daily-home policy')
assert.doesNotMatch(installer, /override:\s*refreshRequested/, 'an explicit install flag must not bypass isolation')
assert.doesNotMatch(installer, /refreshDesktopShortcut\(/, 'installer must never create or refresh a Saker shortcut')
assert.match(installer, /inspectPhysicalDesktopShortcut\(\)/, 'daily installer must inspect the legacy Saker shortcut for removal')
assert.match(installer, /rmSync\(legacy\.shortcutPath/, 'daily installer must remove the legacy Saker shortcut')
assert.ok(installer.indexOf('preflightDesktopShortcut(') >= 0
  && installer.indexOf('preflightDesktopShortcut(') < installer.indexOf('preserveDesktopArtifact('),
  'the daily shortcut must reject a temporary host before any profile or artifact write')
assert.doesNotMatch(installer, /launcherDirectory:/, 'launcher location must be fixed by the shared module')
assert.match(readFileSync(files.update, 'utf8'), /refreshDesktopShortcut\(/, 'standalone update must use the same refresh')
const restore = readFileSync(files.restore, 'utf8')
assert.match(restore, /readDesktopLaunchConfiguration\(/, 'restore must consume the unified launcher config with legacy fallback')
assert.match(restore, /refreshDesktopShortcut\(\{ desktopDirectory, userDataDirectory, workspace, home \}\)/, 'daily restore must refresh the same physical entry')
const shortcut = readFileSync(files.shortcut, 'utf8')
assert.match(shortcut, /\[Environment\]::GetFolderPath\('Desktop'\)/, 'physical Desktop must come from Windows')
assert.match(shortcut, /readAndVerifyLaunchConfig\(assets\.configPath, config\)/, 'saved config must be reread')
assert.match(shortcut, /validateShortcutReadback\(/, 'saved shortcut must be reread through the shared verifier')
const repair = readFileSync(join(root, 'scripts', 'repair-native-desktop-shortcuts.ps1'), 'utf8')
assert.match(repair, /\[switch\]\$Apply/, 'the one-time repair must require an explicit apply switch')
assert.match(repair, /Preview only/, 'the one-time repair must be preview-only by default')
assert.ok(repair.includes('_ref[\\\\/]tmp'), 'the one-time repair must only accept the known temporary-host regression')
assert.doesNotMatch(installer, /repair-native-desktop-shortcuts/, 'the one-time repair must never be invoked by installation')
console.log('ok wiring install/update/restore through the physical daily shortcut contract')

const variants = [
  {
    id: 'allow-temp-host',
    file: 'policy',
    from: "    if (isTemporaryShortcutPath(value)) throw new Error(`${label} must not point into a temporary directory: ${value}`)",
    to: "    if (false && isTemporaryShortcutPath(value)) throw new Error(`${label} must not point into a temporary directory: ${value}`)",
    failure: /FAIL every temporary host dependency is rejected/,
  },
  {
    id: 'skip-workdir-readback',
    file: 'shortcut',
    from: "  samePathOrThrow(actual.workingDirectory, expected.workingDirectory, 'shortcut working directory')",
    to: '  // working directory readback removed',
    failure: /FAIL readback rejects any changed target, arguments, working directory or resource/,
  },
  {
    id: 'skip-icon-path-readback',
    file: 'shortcut',
    from: "  samePathOrThrow(icon.path, expected.iconPath, 'shortcut icon path')",
    to: '  // icon path readback removed',
    failure: /FAIL readback rejects any changed target, arguments, working directory or resource/,
  },
  {
    id: 'ignore-missing-icon-resource',
    file: 'shortcut',
    from: "    if (value !== true) throw new Error(`Shortcut verification failed: ${label} is not readable`)",
    to: "    if (false && value !== true) throw new Error(`Shortcut verification failed: ${label} is not readable`)",
    failure: /FAIL readback rejects any changed target, arguments, working directory or resource/,
  },
]

try {
  for (const variant of variants) {
    const directory = mkdtempSync(join(boundary, `revcheck-desktop-shortcut-${variant.id}-`))
    try {
      const inside = relative(boundary, directory)
      assert(inside && !inside.startsWith('..') && !isAbsolute(inside), 'temporary directory escaped _ref/tmp')
      for (const [name, source] of [
        ['desktop-shortcut-policy.mjs', files.policy],
        ['desktop-shortcut.mjs', files.shortcut],
        ['desktop-launch.ps1', join(root, 'scripts', 'lib', 'desktop-launch.ps1')],
        ['desktop-prune-auth-cookies.mjs', join(root, 'scripts', 'lib', 'desktop-prune-auth-cookies.mjs')],
      ]) copyFileSync(source, join(directory, name))
      const target = join(directory, variant.file === 'policy' ? 'desktop-shortcut-policy.mjs' : 'desktop-shortcut.mjs')
      const source = readFileSync(target, 'utf8')
      assert.equal(source.split(variant.from).length - 1, 1, `${variant.id}: exact mutation anchor`)
      writeFileSync(target, source.replace(variant.from, variant.to))
      const runner = join(directory, 'test-desktop-shortcut.mjs')
      writeFileSync(runner, readFileSync(files.suite, 'utf8'))
      const result = spawnSync(process.execPath, [runner], {
        cwd: root, encoding: 'utf8', env: {
          ...process.env,
          TEMP: boundary,
          TMP: boundary,
          TMPDIR: boundary,
          SAKER_DESKTOP_SHORTCUT_MODULE: join(directory, 'desktop-shortcut.mjs'),
          SAKER_DESKTOP_TEST_BOUNDARY: boundary,
        },
      })
      const output = `${result.stdout || ''}${result.stderr || ''}`
      assert.notEqual(result.status, 0, `${variant.id}: reverse suite must fail\n${output}`)
      assert.match(output, variant.failure, `${variant.id}: targeted assertion must fail\n${output}`)
      console.log(`ok reverse ${variant.id}: targeted shortcut assertion failed`)
    } finally {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
} finally {
  for (const [name, file] of Object.entries(files)) {
    assert.equal(hash(file), before[name], `${name} changed during reverse checks`)
  }
}
