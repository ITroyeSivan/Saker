#requires -Version 5.1
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$HostDirectory,
  [string]$DshHome = $(if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path ([Environment]::GetFolderPath('UserProfile')) '.dsh' }),
  [switch]$Apply
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Normalize-Path([string]$Path) {
  if (-not $Path) { return '' }
  return [IO.Path]::GetFullPath($Path).TrimEnd('\', '/').ToLowerInvariant()
}

function Test-TemporaryPath([string]$Path) {
  return $Path -match '(?i)(^|[\\/])_ref[\\/]tmp([\\/]|$)'
}

function Test-Icon([string]$Path) {
  try {
    Add-Type -AssemblyName System.Drawing
    $icon = [System.Drawing.Icon]::ExtractAssociatedIcon($Path)
    if ($null -eq $icon) { return $false }
    $icon.Dispose()
    return $true
  } catch {
    return $false
  }
}

$hostDirectoryPath = [IO.Path]::GetFullPath($HostDirectory).TrimEnd('\', '/')
$executable = Join-Path $hostDirectoryPath 'DeepSeek Harness.exe'
if (Test-TemporaryPath $hostDirectoryPath) { throw "The persistent host must not be inside _ref/tmp: $hostDirectoryPath" }
if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) { throw "The persistent official executable is missing: $executable" }
if (-not (Test-Icon $executable)) { throw "The persistent official executable has no readable icon resource: $executable" }

$desktop = [Environment]::GetFolderPath('Desktop')
if (-not $desktop -or -not (Test-Path -LiteralPath $desktop -PathType Container)) { throw 'Windows Desktop folder is unavailable.' }
$desktopLink = Join-Path $desktop 'DeepSeek Harness.lnk'
$startMenuLink = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\DeepSeek Harness.lnk'
foreach ($link in @($desktopLink, $startMenuLink)) {
  if (-not (Test-Path -LiteralPath $link -PathType Leaf)) { throw "Expected native shortcut is missing: $link" }
}

$shell = New-Object -ComObject WScript.Shell
$targets = @(
  [pscustomobject]@{ Name = 'Desktop'; Path = $desktopLink },
  [pscustomobject]@{ Name = 'StartMenu'; Path = $startMenuLink }
)
$changes = @()
foreach ($target in $targets) {
  $shortcut = $shell.CreateShortcut($target.Path)
  $temporary = (Test-TemporaryPath $shortcut.TargetPath) -or (Test-TemporaryPath $shortcut.WorkingDirectory) -or (Test-TemporaryPath $shortcut.IconLocation)
  $pointsToHost = (Normalize-Path $shortcut.TargetPath) -eq (Normalize-Path $executable)
  $pointsToOldHost = (Test-TemporaryPath $shortcut.TargetPath) -or (Test-TemporaryPath $shortcut.WorkingDirectory)
  if (-not $temporary -and -not $pointsToHost) {
    throw "$($target.Name) shortcut points at an unrelated target; refusing to overwrite it: $($shortcut.TargetPath)"
  }
  if ($temporary -and -not $pointsToHost -and -not $pointsToOldHost) {
    throw "$($target.Name) shortcut has a temporary icon but an unrelated target; refusing to overwrite it: $($shortcut.TargetPath)"
  }
  $changes += [pscustomobject]@{
    Name = $target.Name
    Path = $target.Path
    BeforeTarget = $shortcut.TargetPath
    BeforeArguments = $shortcut.Arguments
    BeforeWorkingDirectory = $shortcut.WorkingDirectory
    BeforeIconLocation = $shortcut.IconLocation
  }
}

if (-not $Apply) {
  $changes | Format-List
  Write-Host 'Preview only. Re-run with -Apply to repair Desktop and Start Menu DeepSeek Harness.lnk files.'
  exit 0
}

$launcherDirectory = Join-Path $DshHome 'saker-desktop-launcher'
$backupDirectory = Join-Path $launcherDirectory ('native-shortcut-repair-' + (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfffZ'))
New-Item -ItemType Directory -Path $backupDirectory -Force | Out-Null
$backups = @()
foreach ($change in $changes) {
  $backup = Join-Path $backupDirectory (($change.Name) + '-DeepSeek Harness.lnk')
  Copy-Item -LiteralPath $change.Path -Destination $backup
  $backups += [pscustomobject]@{ Original = $change.Path; Backup = $backup }
}
$changes | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $backupDirectory 'before.json') -Encoding UTF8

try {
  foreach ($change in $changes) {
    $shortcut = $shell.CreateShortcut($change.Path)
    $shortcut.TargetPath = $executable
    $shortcut.WorkingDirectory = $hostDirectoryPath
    $shortcut.IconLocation = $executable + ',0'
    $shortcut.Save()

    $check = $shell.CreateShortcut($change.Path)
    if ((Normalize-Path $check.TargetPath) -ne (Normalize-Path $executable)) {
      throw "$($change.Name) target readback failed: $($check.TargetPath)"
    }
    if ((Normalize-Path $check.WorkingDirectory) -ne (Normalize-Path $hostDirectoryPath)) {
      throw "$($change.Name) working-directory readback failed: $($check.WorkingDirectory)"
    }
    if ((Normalize-Path (($check.IconLocation -split ',')[0])) -ne (Normalize-Path $executable)) {
      throw "$($change.Name) icon readback failed: $($check.IconLocation)"
    }
    if ($check.Arguments -ne $change.BeforeArguments) {
      throw "$($change.Name) arguments changed during repair"
    }
    if (-not (Test-Icon $check.TargetPath)) {
      throw "$($change.Name) target icon resource is not readable"
    }
    Write-Host "Repaired $($change.Name): $($change.Path)"
  }
} catch {
  foreach ($backup in $backups) {
    if (Test-Path -LiteralPath $backup.Backup -PathType Leaf) {
      Copy-Item -LiteralPath $backup.Backup -Destination $backup.Original -Force
    }
  }
  throw ("Repair failed and the original shortcuts were restored. Backup: " + $backupDirectory + "`n" + $_.Exception.Message)
}

Write-Host "Native shortcut repair complete. Backup: $backupDirectory"
Write-Host 'Windows Apps installation registration is intentionally not modified; the official host installer owns it.'
