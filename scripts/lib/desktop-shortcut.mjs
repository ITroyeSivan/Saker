import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import {
  assertDailyDesktopHome,
  assertPersistentDailyShortcutPaths,
  dailyDesktopHome,
  isTemporaryShortcutPath,
  pathIsInside,
  pathsEqual,
  shouldRefreshDailyShortcut,
} from './desktop-shortcut-policy.mjs'

const moduleDirectory = dirname(fileURLToPath(import.meta.url))
export const DESKTOP_SHORTCUT_NAME = 'Saker (dsh Desktop).lnk'
export const LAUNCHER_DIRECTORY_NAME = 'saker-desktop-launcher'
export const LAUNCH_CONFIG_NAME = 'saker-desktop-launch.json'
const SHORTCUT_DESCRIPTION = 'Saker / dsh Desktop'

export function dailyLauncherDirectory(home) {
  return join(resolve(home), LAUNCHER_DIRECTORY_NAME)
}

export function deployDesktopLauncherAssets({ toolsDirectory, config }) {
  mkdirSync(toolsDirectory, { recursive: true })
  const launcher = join(toolsDirectory, 'Start-SakerDesktop.ps1')
  const cookiePruner = join(toolsDirectory, 'prune-desktop-auth-cookies.mjs')
  const configPath = join(toolsDirectory, LAUNCH_CONFIG_NAME)
  copyFileSync(join(moduleDirectory, 'desktop-launch.ps1'), launcher)
  copyFileSync(join(moduleDirectory, 'desktop-prune-auth-cookies.mjs'), cookiePruner)
  // BOM permits Windows PowerShell 5.1 to read Chinese paths reliably.
  writeFileSync(configPath, '\uFEFF' + JSON.stringify(config, null, 2) + '\n')
  return { launcher, cookiePruner, configPath }
}

function readJsonFile(file, label = file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`Cannot read ${label}: ${error.message}`)
  }
}

/**
 * Read only launcher configuration used by older shortcuts. New writes always
 * use <DSH_HOME>/saker-desktop-launcher. Precedence is unified config, then the
 * launcher named by the existing shortcut, then the historical workspace copy.
 */
export function readDesktopLaunchConfiguration({ home, workspace, shortcutConfigPath } = {}) {
  if (typeof home !== 'string' || !home.trim()) throw new Error('home is required to read desktop launcher configuration')
  const candidates = [join(dailyLauncherDirectory(home), LAUNCH_CONFIG_NAME)]
  if (shortcutConfigPath) candidates.push(resolve(shortcutConfigPath))
  if (workspace) candidates.push(join(resolve(workspace), '_ref', 'tools', LAUNCH_CONFIG_NAME))
  const config = {}
  const sources = []
  const seen = new Set()
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const file = resolve(candidates[index])
    const key = process.platform === 'win32' ? file.toLowerCase() : file
    if (seen.has(key) || !existsSync(file)) continue
    seen.add(key)
    Object.assign(config, readJsonFile(file, `desktop launcher configuration ${file}`))
    sources.push(file)
  }
  return { config, sources: sources.reverse() }
}

export function inspectPhysicalDesktopShortcut({ spawn = spawnSync } = {}) {
  const shortcutName = DESKTOP_SHORTCUT_NAME.replaceAll("'", "''")
  const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $desktop=[Environment]::GetFolderPath('Desktop'); if(-not $desktop -or -not (Test-Path -LiteralPath $desktop -PathType Container)){throw 'Windows Desktop folder unavailable'}; $path=Join-Path $desktop '${shortcutName}'; $value=[ordered]@{desktopDirectory=$desktop;shortcutPath=$path;shortcutExists=$false;targetPath=$null;arguments=$null;workingDirectory=$null;iconLocation=$null;launcherPath=$null;settingsPath=$null}; if(Test-Path -LiteralPath $path -PathType Leaf){$shell=New-Object -ComObject WScript.Shell; $link=$shell.CreateShortcut($path); $value.shortcutExists=$true; $value.targetPath=$link.TargetPath; $value.arguments=$link.Arguments; $value.workingDirectory=$link.WorkingDirectory; $value.iconLocation=$link.IconLocation; if($link.Arguments -match '-File\\s+"([^"]*Start-SakerDesktop\\.ps1)"'){$value.launcherPath=$Matches[1]} elseif($link.Arguments -match '-File\\s+(\\S*Start-SakerDesktop\\.ps1)'){$value.launcherPath=$Matches[1]}; if($value.launcherPath){$candidate=Join-Path (Split-Path -Parent $value.launcherPath) '${LAUNCH_CONFIG_NAME}'; if(Test-Path -LiteralPath $candidate -PathType Leaf){$value.settingsPath=$candidate}}}; [pscustomobject]$value | ConvertTo-Json -Compress`
  const result = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, env: process.env,
  })
  if (result.error || result.status !== 0) throw result.error || new Error(result.stderr || 'Cannot read the current user Desktop.')
  const raw = String(result.stdout || '').trim().replace(/^\uFEFF/, '')
  if (!raw) throw new Error('Cannot read the current user Desktop: empty inspection result.')
  return JSON.parse(raw)
}

function defaultUserDataDirectory() {
  return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), '@deepseek-ai', 'dsh-desktop')
}

function samePathOrThrow(actual, expected, label) {
  if (!pathsEqual(actual, expected)) throw new Error(`${label} changed: expected ${expected}, got ${actual}`)
}

/**
 * Pure path contract for the physical daily entry. `checkFiles` defaults to
 * true; tests may disable file probes while exercising path invariants.
 */
export function assertDesktopShortcutPlan(plan, { checkFiles = true, fileExists = existsSync, stat = statSync } = {}) {
  const required = {
    home: plan.home,
    physicalDesktopDirectory: plan.physicalDesktopDirectory,
    shortcutPath: plan.shortcutPath,
    hostDirectory: plan.hostDirectory,
    executablePath: plan.executablePath,
    launcherDirectory: plan.launcherDirectory,
    launcherPath: plan.launcherPath,
    cookiePrunerPath: plan.cookiePrunerPath,
    configPath: plan.configPath,
    workspace: plan.workspace,
    userDataDirectory: plan.userDataDirectory,
    profileDirectory: plan.profileDirectory,
    profileManifest: plan.profileManifest,
    nodeExecutable: plan.nodeExecutable,
    iconPath: plan.iconPath,
    targetPath: plan.targetPath,
  }
  assertPersistentDailyShortcutPaths(required)
  assertDailyDesktopHome({ home: plan.home, dailyHome: plan.dailyHome || dailyDesktopHome() })
  if (!pathsEqual(plan.launcherDirectory, dailyLauncherDirectory(plan.home))) {
    throw new Error(`Daily launcher must live at ${dailyLauncherDirectory(plan.home)}; refusing ${plan.launcherDirectory}`)
  }
  if (!pathsEqual(plan.shortcutPath, join(plan.physicalDesktopDirectory, DESKTOP_SHORTCUT_NAME))) {
    throw new Error(`Daily shortcut must be ${join(plan.physicalDesktopDirectory, DESKTOP_SHORTCUT_NAME)}`)
  }
  if (!pathsEqual(plan.hostDirectory, dirname(plan.executablePath))) {
    throw new Error('The official executable must sit directly in the selected persistent host directory')
  }
  if (basename(plan.executablePath).toLowerCase() !== 'deepseek harness.exe') {
    throw new Error('The daily shortcut must point at DeepSeek Harness.exe')
  }
  if (!pathsEqual(plan.iconPath, plan.executablePath)) {
    throw new Error('The shortcut icon must come from the same persistent official executable')
  }
  if (!pathIsInside(plan.launcherDirectory, plan.launcherPath)
    || !pathIsInside(plan.launcherDirectory, plan.cookiePrunerPath)
    || !pathIsInside(plan.launcherDirectory, plan.configPath)) {
    throw new Error('Launcher assets escaped the daily launcher directory')
  }
  if (!pathsEqual(plan.profileDirectory, join(plan.home, 'profiles', 'desktop'))
    || !pathsEqual(plan.profileManifest, join(plan.profileDirectory, 'package.json'))) {
    throw new Error('The daily shortcut must use the desktop profile under the daily DSH_HOME')
  }
  if (!checkFiles) return plan

  for (const [label, file] of Object.entries({
    target: plan.targetPath,
    executable: plan.executablePath,
    launcher: plan.launcherPath,
    cookiePruner: plan.cookiePrunerPath,
    config: plan.configPath,
    profileManifest: plan.profileManifest,
    node: plan.nodeExecutable,
  })) {
    if (!fileExists(file) || !stat(file).isFile()) throw new Error(`Daily shortcut ${label} file is missing: ${file}`)
  }
  for (const [label, directory] of Object.entries({
    home: plan.home,
    physicalDesktop: plan.physicalDesktopDirectory,
    workspace: plan.workspace,
    userData: plan.userDataDirectory,
    profile: plan.profileDirectory,
  })) {
    if (!fileExists(directory) || !stat(directory).isDirectory()) throw new Error(`Daily shortcut ${label} directory is missing: ${directory}`)
  }
  return plan
}

function parseIconLocation(value) {
  if (typeof value !== 'string' || !value.trim()) return { path: '', index: null }
  const comma = value.lastIndexOf(',')
  if (comma < 0) return { path: value, index: null }
  const index = Number(value.slice(comma + 1))
  return { path: value.slice(0, comma), index: Number.isInteger(index) ? index : null }
}

/**
 * Verify exactly what WScript.Shell read back after Save(), including that the
 * target, working directory and icon resource can still be read.
 */
export function validateShortcutReadback({ expected, actual }) {
  if (!actual) throw new Error('Shortcut verification failed: missing readback')
  samePathOrThrow(actual.shortcutPath, expected.shortcutPath, 'shortcut path')
  samePathOrThrow(actual.targetPath, expected.targetPath, 'shortcut target')
  samePathOrThrow(actual.workingDirectory, expected.workingDirectory, 'shortcut working directory')
  if (actual.arguments !== expected.arguments) {
    throw new Error(`Shortcut arguments changed: expected ${expected.arguments}, got ${actual.arguments}`)
  }
  const icon = parseIconLocation(actual.iconLocation)
  samePathOrThrow(icon.path, expected.iconPath, 'shortcut icon path')
  if (icon.index !== 0) throw new Error(`Shortcut icon index must be 0; got ${actual.iconLocation}`)
  for (const [label, value] of Object.entries({
    target: actual.targetReadable,
    workspace: actual.workspaceReadable,
    launcher: actual.launcherReadable,
    config: actual.configReadable,
    profile: actual.profileReadable,
    icon: actual.iconReadable,
    iconResource: actual.iconResourceReadable,
  })) {
    if (value !== true) throw new Error(`Shortcut verification failed: ${label} is not readable`)
  }
  return true
}

/**
 * Create one shortcut and read it back through WScript.Shell. The physical
 * Desktop decision belongs to refreshDesktopShortcut; this lower-level function
 * is exported so the same round-trip can be verified against a fixture .lnk.
 */
export function writeAndVerifyDesktopShortcut(plan, { spawn = spawnSync } = {}) {
  mkdirSync(plan.tempDirectory, { recursive: true })
  const payload = Buffer.from(JSON.stringify({
    ...plan,
    description: SHORTCUT_DESCRIPTION,
    iconLocation: plan.iconPath + ',0',
  }), 'utf8').toString('base64')
  const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $plan=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json; function Require-File([string]$path,[string]$label){if(-not (Test-Path -LiteralPath $path -PathType Leaf)){throw ($label + ' file is missing: ' + $path)}}; function Require-Dir([string]$path,[string]$label){if(-not (Test-Path -LiteralPath $path -PathType Container)){throw ($label + ' directory is missing: ' + $path)}}; Require-File $plan.targetPath 'shortcut target'; Require-File $plan.executablePath 'official executable'; Require-File $plan.launcherPath 'launcher'; Require-File $plan.cookiePrunerPath 'cookie pruner'; Require-File $plan.configPath 'launcher config'; Require-File $plan.profileManifest 'daily profile'; Require-File $plan.nodeExecutable 'Node runtime'; Require-Dir $plan.workspace 'working directory'; Require-Dir $plan.userDataDirectory 'daily user data'; Add-Type -AssemblyName System.Drawing; function Test-Icon([string]$path){try{$icon=[System.Drawing.Icon]::ExtractAssociatedIcon($path); if($null -eq $icon){return $false}; $icon.Dispose(); return $true}catch{return $false}}; if(-not (Test-Icon $plan.iconPath)){throw ('Official executable has no readable icon resource: ' + $plan.iconPath)}; $shell=New-Object -ComObject WScript.Shell; $link=$shell.CreateShortcut($plan.shortcutPath); $link.TargetPath=$plan.targetPath; $link.Arguments=$plan.arguments; $link.WorkingDirectory=$plan.workingDirectory; $link.IconLocation=$plan.iconLocation; $link.Description=$plan.description; $link.Save(); $check=$shell.CreateShortcut($plan.shortcutPath); $iconValue=[string]$check.IconLocation; $comma=$iconValue.LastIndexOf(','); $iconFile=if($comma -ge 0){$iconValue.Substring(0,$comma)}else{$iconValue}; $actual=[ordered]@{shortcutPath=$check.FullName;targetPath=$check.TargetPath;arguments=$check.Arguments;workingDirectory=$check.WorkingDirectory;iconLocation=$check.IconLocation;targetReadable=(Test-Path -LiteralPath $check.TargetPath -PathType Leaf);workspaceReadable=(Test-Path -LiteralPath $check.WorkingDirectory -PathType Container);launcherReadable=(Test-Path -LiteralPath $plan.launcherPath -PathType Leaf);configReadable=(Test-Path -LiteralPath $plan.configPath -PathType Leaf);profileReadable=(Test-Path -LiteralPath $plan.profileManifest -PathType Leaf);iconReadable=(Test-Icon $iconFile);iconResourceReadable=(Test-Icon $check.TargetPath)}; [pscustomobject]$actual | ConvertTo-Json -Compress`
  const result = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true,
    env: { ...process.env, TEMP: plan.tempDirectory, TMP: plan.tempDirectory, TMPDIR: plan.tempDirectory },
  })
  if (result.error || result.status !== 0) throw result.error || new Error(result.stderr || 'Desktop shortcut update failed.')
  const raw = String(result.stdout || '').trim().replace(/^\uFEFF/, '')
  if (!raw) throw new Error('Desktop shortcut update failed: no readback was returned.')
  const actual = JSON.parse(raw)
  validateShortcutReadback({
    expected: {
      shortcutPath: plan.shortcutPath,
      targetPath: plan.targetPath,
      arguments: plan.arguments,
      workingDirectory: plan.workingDirectory,
      iconPath: plan.iconPath,
    },
    actual,
  })
  return actual
}

function assertExistingDirectory(directory, label) {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) throw new Error(`${label} is missing: ${directory}`)
}

function assertExistingFile(file, label) {
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`${label} is missing: ${file}`)
}

function readAndVerifyLaunchConfig(configPath, expected) {
  const persisted = readJsonFile(configPath, 'persisted desktop launcher configuration')
  samePathOrThrow(persisted.desktopDirectory, expected.desktopDirectory, 'launcher desktop directory')
  samePathOrThrow(persisted.userDataDirectory, expected.userDataDirectory, 'launcher user data directory')
  samePathOrThrow(persisted.home, expected.home, 'launcher DSH_HOME')
  samePathOrThrow(persisted.workspace, expected.workspace, 'launcher working directory')
  samePathOrThrow(persisted.tempDirectory, expected.tempDirectory, 'launcher temporary directory')
  samePathOrThrow(persisted.nodeExecutable, expected.nodeExecutable, 'launcher Node runtime')
  return persisted
}

function prepareDailyShortcutRefresh({
  desktopDirectory,
  workspace,
  userDataDirectory,
  home = process.env.DSH_HOME || join(homedir(), '.dsh'),
} = {}) {
  if (process.platform !== 'win32') throw new Error('Desktop shortcut maintenance currently supports Windows only.')
  const dailyHome = dailyDesktopHome()
  const daily = assertDailyDesktopHome({ home, dailyHome })
  if (!shouldRefreshDailyShortcut({ home: daily, dailyHome }).refresh) {
    throw new Error(`Refusing to refresh the physical desktop shortcut from an isolated DSH_HOME: ${daily}`)
  }
  const discovered = inspectPhysicalDesktopShortcut()
  if (!pathsEqual(discovered.shortcutPath, join(discovered.desktopDirectory, DESKTOP_SHORTCUT_NAME))) {
    throw new Error('Windows returned an unexpected physical desktop shortcut path')
  }
  const priorWorkspace = workspace || discovered.workingDirectory || process.cwd()
  const previousConfig = readDesktopLaunchConfiguration({
    home: daily,
    workspace: priorWorkspace,
    shortcutConfigPath: discovered.settingsPath,
  }).config
  if (!desktopDirectory && !previousConfig.desktopDirectory) throw new Error('Select the official Desktop installation directory.')
  const hostDirectory = resolve(desktopDirectory || previousConfig.desktopDirectory)
  const executablePath = join(hostDirectory, 'DeepSeek Harness.exe')
  const launchWorkspace = resolve(workspace || previousConfig.workspace || discovered.workingDirectory || daily)
  const resolvedUserData = resolve(userDataDirectory || previousConfig.userDataDirectory || defaultUserDataDirectory())
  const launcherDirectory = dailyLauncherDirectory(daily)
  const profileDirectory = join(daily, 'profiles', 'desktop')
  const configPath = join(launcherDirectory, LAUNCH_CONFIG_NAME)
  const nodeCandidate = previousConfig.nodeExecutable && !isTemporaryShortcutPath(previousConfig.nodeExecutable) && existsSync(previousConfig.nodeExecutable)
    ? previousConfig.nodeExecutable
    : process.execPath
  const config = {
    desktopDirectory: hostDirectory,
    // Updating the executable must not change the daily browser profile.
    userDataDirectory: resolvedUserData,
    home: daily,
    workspace: launchWorkspace,
    tempDirectory: join(launchWorkspace, '_ref', 'tmp'),
    nodeExecutable: resolve(nodeCandidate),
  }
  for (const field of ['cftPath', 'labConfig']) {
    if (previousConfig[field]) {
      if (isTemporaryShortcutPath(previousConfig[field])) {
        throw new Error(`${field} must not point into a temporary directory: ${previousConfig[field]}`)
      }
      config[field] = previousConfig[field]
    }
  }
  const interfaceScale = Number(previousConfig.interfaceScale)
  if (Number.isFinite(interfaceScale) && interfaceScale > 0) {
    config.interfaceScale = interfaceScale
  }
  const launcherPath = join(launcherDirectory, 'Start-SakerDesktop.ps1')
  const plan = {
    home: daily,
    dailyHome,
    previousDesktopDirectory: previousConfig.desktopDirectory ? resolve(previousConfig.desktopDirectory) : '',
    physicalDesktopDirectory: resolve(discovered.desktopDirectory),
    shortcutPath: resolve(discovered.shortcutPath),
    hostDirectory,
    executablePath,
    launcherDirectory,
    launcherPath,
    cookiePrunerPath: join(launcherDirectory, 'prune-desktop-auth-cookies.mjs'),
    configPath,
    workspace: launchWorkspace,
    userDataDirectory: resolvedUserData,
    profileDirectory,
    profileManifest: join(profileDirectory, 'package.json'),
    nodeExecutable: config.nodeExecutable,
    iconPath: executablePath,
    targetPath: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    arguments: `-NoLogo -NoProfile -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File "${launcherPath}"`,
    workingDirectory: launchWorkspace,
    tempDirectory: config.tempDirectory,
  }
  assertDesktopShortcutPlan(plan, { checkFiles: false })
  // Validate all pre-existing dependencies before touching the launcher or link.
  for (const [label, file] of Object.entries({ officialExecutable: executablePath, nodeRuntime: config.nodeExecutable, target: plan.targetPath })) {
    assertExistingFile(file, label)
  }
  for (const [label, directory] of Object.entries({ home: daily, workspace: launchWorkspace, userData: resolvedUserData, profile: profileDirectory })) {
    assertExistingDirectory(directory, label)
  }
  assertExistingFile(plan.profileManifest, 'daily profile manifest')
  return { plan, config, dailyHome }
}

/**
 * Validate every input the physical daily shortcut will use without writing
 * launcher files or the .lnk. Installers call this before any profile mutation.
 */
export function preflightDesktopShortcut(options = {}) {
  return prepareDailyShortcutRefresh(options).plan
}

/**
 * Refresh the physical daily shortcut. The physical Desktop path is discovered
 * from Windows itself; callers cannot substitute a different desktop folder.
 */
export function refreshDesktopShortcut(options = {}) {
  const { writeShortcut = writeAndVerifyDesktopShortcut } = options
  const { plan, config } = prepareDailyShortcutRefresh(options)

  mkdirSync(plan.launcherDirectory, { recursive: true })
  const backupDirectory = join(plan.launcherDirectory, 'backups')
  mkdirSync(backupDirectory, { recursive: true })
  const assetBackup = join(backupDirectory, 'refresh-' + new Date().toISOString().replace(/[:.]/g, '-'))
  mkdirSync(assetBackup, { recursive: true })
  const priorAssets = [plan.launcherPath, plan.cookiePrunerPath, plan.configPath].map(file => {
    const existed = existsSync(file)
    if (existed) copyFileSync(file, join(assetBackup, basename(file)))
    return { file, existed, backup: join(assetBackup, basename(file)) }
  })
  if (existsSync(plan.configPath)) {
    copyFileSync(plan.configPath, join(plan.launcherDirectory, 'saker-desktop-launch.previous.json'))
  }
  const previousShortcut = join(assetBackup, DESKTOP_SHORTCUT_NAME + '.previous')
  const hadPreviousShortcut = existsSync(plan.shortcutPath)
  if (hadPreviousShortcut) copyFileSync(plan.shortcutPath, previousShortcut)
  else rmSync(previousShortcut, { force: true })
  try {
    const assets = deployDesktopLauncherAssets({ toolsDirectory: plan.launcherDirectory, config })
    assertDesktopShortcutPlan(plan, { checkFiles: true })
    const persistedConfig = readAndVerifyLaunchConfig(assets.configPath, config)
    const actual = writeShortcut(plan)
    return {
      shortcut: actual.shortcutPath,
      desktopDirectory: plan.physicalDesktopDirectory,
      launcher: assets.launcher,
      cookiePruner: assets.cookiePruner,
      configPath: assets.configPath,
      config: persistedConfig,
      previousShortcut: hadPreviousShortcut ? previousShortcut : null,
      readback: actual,
    }
  } catch (error) {
    if (hadPreviousShortcut && existsSync(previousShortcut)) copyFileSync(previousShortcut, plan.shortcutPath)
    else rmSync(plan.shortcutPath, { force: true })
    for (const prior of priorAssets) {
      if (prior.existed) copyFileSync(prior.backup, prior.file)
      else rmSync(prior.file, { force: true })
    }
    throw error
  }
}
