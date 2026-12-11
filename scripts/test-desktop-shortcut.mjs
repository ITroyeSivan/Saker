import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const boundary = process.env.SAKER_DESKTOP_TEST_BOUNDARY
  ? resolve(process.env.SAKER_DESKTOP_TEST_BOUNDARY)
  : resolve(root, '..', '_ref', 'tmp')
mkdirSync(boundary, { recursive: true })
const fixture = mkdtempSync(join(boundary, 'desktop-shortcut-'))
const moduleUrl = process.env.SAKER_DESKTOP_SHORTCUT_MODULE
  ? pathToFileURL(resolve(process.env.SAKER_DESKTOP_SHORTCUT_MODULE)).href
  : new URL('./lib/desktop-shortcut.mjs', import.meta.url).href
const {
  DESKTOP_SHORTCUT_NAME,
  assertDesktopShortcutPlan,
  deployDesktopLauncherAssets,
  readDesktopLaunchConfiguration,
  refreshDesktopShortcut,
  validateShortcutReadback,
  writeAndVerifyDesktopShortcut,
} = await import(moduleUrl)

let failed = 0
function test(label, fn) {
  try {
    fn()
    console.log('ok ' + label)
  } catch (error) {
    failed += 1
    console.log('FAIL ' + label + ': ' + (error.stack || error.message))
  }
}

const fakeHome = 'C:\\Users\\Public\\.dsh'
const fakeDesktop = 'C:\\Users\\Public\\Desktop'
const fakeHost = 'E:\\persistent\\DeepSeekHarness'
const fakeWorkspace = 'E:\\工作\\WorkBuddy\\WebSec\\dsh'
const fakeUserData = 'E:\\工作\\WorkBuddy\\WebSec\\dsh\\_ref\\desktop-data'
const fakeLauncherDirectory = join(fakeHome, 'saker-desktop-launcher')
const fakeProfile = join(fakeHome, 'profiles', 'desktop')
const basePlan = {
  home: fakeHome,
  dailyHome: fakeHome,
  physicalDesktopDirectory: fakeDesktop,
  shortcutPath: join(fakeDesktop, DESKTOP_SHORTCUT_NAME),
  hostDirectory: fakeHost,
  executablePath: join(fakeHost, 'DeepSeek Harness.exe'),
  launcherDirectory: fakeLauncherDirectory,
  launcherPath: join(fakeLauncherDirectory, 'Start-SakerDesktop.ps1'),
  cookiePrunerPath: join(fakeLauncherDirectory, 'prune-desktop-auth-cookies.mjs'),
  configPath: join(fakeLauncherDirectory, 'saker-desktop-launch.json'),
  workspace: fakeWorkspace,
  userDataDirectory: fakeUserData,
  profileDirectory: fakeProfile,
  profileManifest: join(fakeProfile, 'package.json'),
  nodeExecutable: process.execPath,
  iconPath: join(fakeHost, 'DeepSeek Harness.exe'),
  targetPath: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
}

try {
  test('the daily plan accepts only the physical desktop, daily launcher and persistent host', () => {
    assert.equal(assertDesktopShortcutPlan(basePlan, { checkFiles: false }), basePlan)
  })

  test('every temporary host dependency is rejected before the link write', () => {
    const tempHost = join(boundary, 'dsh-0.2.2-rc.5-stable', 'DeepSeekHarness')
    const poisoned = [
      ['host', { hostDirectory: tempHost, executablePath: join(tempHost, 'DeepSeek Harness.exe'), iconPath: join(tempHost, 'DeepSeek Harness.exe') }],
      ['workspace', { workspace: join(boundary, 'workspace') }],
      ['user data', { userDataDirectory: join(boundary, 'profile') }],
      ['launcher', { launcherDirectory: join(fakeHome, '_ref', 'tools') }],
      ['profile', { profileDirectory: join(boundary, 'home', 'profiles', 'desktop') }],
    ]
    for (const [label, replacement] of poisoned) {
      assert.throws(() => assertDesktopShortcutPlan({ ...basePlan, ...replacement }, { checkFiles: false }),
        /temporary directory|Daily launcher must live|daily DSH_HOME/, label)
    }
    assert.throws(() => assertDesktopShortcutPlan({
      ...basePlan,
      shortcutPath: join(fakeHost, DESKTOP_SHORTCUT_NAME),
    }, { checkFiles: false }), /Daily shortcut must be/)
    assert.throws(() => assertDesktopShortcutPlan({
      ...basePlan,
      iconPath: join(fakeHost, 'other.exe'),
    }, { checkFiles: false }), /same persistent official executable/)
  })

  test('readback rejects any changed target, arguments, working directory or resource', () => {
    const expected = {
      shortcutPath: join(fakeDesktop, DESKTOP_SHORTCUT_NAME),
      targetPath: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      arguments: `-NoLogo -NoProfile -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File "${basePlan.launcherPath}"`,
      workingDirectory: fakeWorkspace,
      iconPath: basePlan.iconPath,
    }
    const actual = {
      shortcutPath: expected.shortcutPath,
      targetPath: expected.targetPath,
      arguments: expected.arguments,
      workingDirectory: expected.workingDirectory,
      iconLocation: expected.iconPath + ',0',
      targetReadable: true,
      workspaceReadable: true,
      launcherReadable: true,
      configReadable: true,
      profileReadable: true,
      iconReadable: true,
      iconResourceReadable: true,
    }
    assert.equal(validateShortcutReadback({ expected, actual }), true)
    for (const [label, change] of [
      ['target', { targetPath: expected.targetPath + '.old' }],
      ['arguments', { arguments: expected.arguments + ' --old' }],
      ['working directory', { workingDirectory: join(fakeWorkspace, '_ref', 'tmp') }],
      ['icon path', { iconLocation: join(fakeHost, 'old.exe') + ',0' }],
      ['icon resource', { iconResourceReadable: false }],
    ]) {
      assert.throws(() => validateShortcutReadback({ expected, actual: { ...actual, ...change } }), /changed|arguments|icon|not readable/, label)
    }
  })

  test('the unified config wins while missing legacy fields remain readable', () => {
    const home = join(fixture, 'config-home')
    const workspace = join(fixture, 'config-workspace')
    const launcher = join(home, 'saker-desktop-launcher')
    mkdirSync(launcher, { recursive: true })
    mkdirSync(join(workspace, '_ref', 'tools'), { recursive: true })
    writeFileSync(join(launcher, 'saker-desktop-launch.json'), JSON.stringify({
      workspace: 'E:\\new-workspace',
      userDataDirectory: 'E:\\new-user-data',
    }))
    writeFileSync(join(workspace, '_ref', 'tools', 'saker-desktop-launch.json'), JSON.stringify({
      workspace: 'E:\\legacy-workspace',
      userDataDirectory: 'E:\\legacy-user-data',
      cftPath: 'E:\\software\\ChromeForTesting\\chrome.exe',
    }))
    const discovered = join(fixture, 'discovered.json')
    writeFileSync(discovered, JSON.stringify({
      workspace: 'E:\\shortcut-workspace',
      userDataDirectory: 'E:\\shortcut-user-data',
      labConfig: 'E:\\lab.json',
    }))
    const { config, sources } = readDesktopLaunchConfiguration({ home, workspace, shortcutConfigPath: discovered })
    assert.equal(config.workspace, 'E:\\new-workspace')
    assert.equal(config.userDataDirectory, 'E:\\new-user-data')
    assert.equal(config.cftPath, 'E:\\software\\ChromeForTesting\\chrome.exe')
    assert.equal(config.labConfig, 'E:\\lab.json')
    assert.equal(sources.length, 3)
    rmSync(join(launcher, 'saker-desktop-launch.json'))
    const legacyOnly = readDesktopLaunchConfiguration({ home, workspace }).config
    assert.equal(legacyOnly.workspace, 'E:\\legacy-workspace')
    assert.equal(legacyOnly.userDataDirectory, 'E:\\legacy-user-data')
    const shortcutOnly = readDesktopLaunchConfiguration({ home, workspace, shortcutConfigPath: discovered }).config
    assert.equal(shortcutOnly.workspace, 'E:\\shortcut-workspace')
    assert.equal(shortcutOnly.userDataDirectory, 'E:\\shortcut-user-data')
  })

  test('the isolated refresh path is refused before Windows Desktop inspection', () => {
    assert.throws(() => refreshDesktopShortcut({
      desktopDirectory: 'E:\\persistent\\DeepSeekHarness',
      home: join(fixture, 'isolated-home'),
    }), /only use the daily DSH_HOME/)
  })

  test('Save() is followed by an exact readback of target, args, workdir and icon resource', () => {
    const home = join(fixture, 'roundtrip-home')
    const desktop = join(fixture, 'roundtrip-desktop')
    const host = join(fixture, 'roundtrip-host')
    const workspace = join(fixture, 'roundtrip-workspace')
    const userData = join(fixture, 'roundtrip-user-data')
    const profile = join(home, 'profiles', 'desktop')
    const launcherDirectory = join(home, 'saker-desktop-launcher')
    for (const directory of [desktop, host, workspace, userData, profile]) mkdirSync(directory, { recursive: true })
    const sourceExecutable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe')
    const executablePath = join(host, 'DeepSeek Harness.exe')
    copyFileSync(sourceExecutable, executablePath)
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'fixture-profile' }))
    const config = {
      desktopDirectory: host,
      userDataDirectory: userData,
      home,
      workspace,
      tempDirectory: join(fixture, 'roundtrip-child-temp'),
      nodeExecutable: process.execPath,
    }
    const assets = deployDesktopLauncherAssets({ toolsDirectory: launcherDirectory, config })
    const persisted = JSON.parse(readFileSync(assets.configPath, 'utf8').replace(/^\uFEFF/, ''))
    assert.equal(persisted.workspace, workspace)
    assert.equal(persisted.userDataDirectory, userData)
    const shortcutPath = join(desktop, DESKTOP_SHORTCUT_NAME)
    const argumentsValue = `-NoLogo -NoProfile -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File "${assets.launcher}"`
    const actual = writeAndVerifyDesktopShortcut({
      shortcutPath,
      targetPath: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      arguments: argumentsValue,
      workingDirectory: workspace,
      iconPath: executablePath,
      executablePath,
      launcherPath: assets.launcher,
      cookiePrunerPath: assets.cookiePruner,
      configPath: assets.configPath,
      profileManifest: join(profile, 'package.json'),
      nodeExecutable: process.execPath,
      workspace,
      userDataDirectory: userData,
      tempDirectory: join(fixture, 'roundtrip-child-temp'),
    })
    assert.equal(existsSync(shortcutPath), true)
    assert.equal(actual.targetPath.toLowerCase(), join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe').toLowerCase())
    assert.equal(actual.arguments, argumentsValue)
    assert.equal(actual.workingDirectory.toLowerCase(), workspace.toLowerCase())
    assert.equal(actual.iconLocation.toLowerCase(), executablePath.toLowerCase() + ',0')
    assert.equal(actual.iconResourceReadable, true)
  })
} finally {
  rmSync(fixture, { recursive: true, force: true })
}

console.log('Fixture verification only: the real Windows Desktop and current Saker shortcut are untouched.')
process.exitCode = failed ? 1 : 0
