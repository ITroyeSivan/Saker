// 桌面快捷方式是「日常入口」，隔离安装和临时宿主都不能重写物理桌面。
//
// 2026-11-30 现场：官方 NSIS 曾把桌面 DeepSeek Harness.lnk 指向 _ref/tmp 下的
// 临时宿主；Saker 旧入口也会在首次安装时把 launcher 放到解压目录。这里把路径
// 规则收敛成可独立反证的纯函数，安装器、独立刷新和回退共用。
import { homedir, tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

const normalize = value => {
  const absolute = resolve(value)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

export function pathsEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left.trim() || !right.trim()) return false
  return normalize(left) === normalize(right)
}

export function pathIsInside(parent, candidate) {
  if (typeof parent !== 'string' || typeof candidate !== 'string' || !parent.trim() || !candidate.trim()) return false
  const base = normalize(parent)
  const target = normalize(candidate)
  if (target === base) return true
  const rel = relative(base, target)
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

export function dailyDesktopHome() {
  return resolve(join(homedir(), '.dsh'))
}

export function shouldRefreshDailyShortcut({ home, override = false, dailyHome = dailyDesktopHome() } = {}) {
  if (typeof home !== 'string' || !home.trim()) throw new Error('home is required to decide whether the daily shortcut may be refreshed')
  const target = resolve(home)
  const daily = resolve(dailyHome)
  const sameHome = pathsEqual(target, daily)
  return {
    refresh: sameHome,
    sameHome,
    home: target,
    dailyHome: daily,
    // Kept in the return value so callers can explicitly report that an old
    // `--refresh-shortcut` request was ignored rather than silently weakening
    // the physical-desktop boundary.
    overrideIgnored: override === true && !sameHome,
  }
}

export function isTemporaryShortcutPath(value, { tempRoot = tmpdir() } = {}) {
  if (typeof value !== 'string' || !value.trim()) return false
  const candidates = [resolve(value)]
  try { candidates.push(realpathSync.native(value)) } catch { /* Paths may not exist before first install. */ }
  for (const absolute of candidates) {
    const segments = absolute.split(/[\\/]+/).filter(Boolean).map(segment => segment.toLowerCase())
    for (let index = 0; index < segments.length - 1; index += 1) {
      if (segments[index] === '_ref' && segments[index + 1] === 'tmp') return true
    }
    if (tempRoot && pathIsInside(tempRoot, absolute)) return true
  }
  return false
}

/**
 * All paths that the physical daily shortcut will read at launch time. The
 * launcher's own `tempDirectory` is intentionally not part of this list: the
 * workspace rule requires it to stay under `_ref/tmp`.
 */
export function assertPersistentDailyShortcutPaths(paths) {
  for (const [label, value] of Object.entries(paths)) {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required for the daily desktop shortcut`)
    if (isTemporaryShortcutPath(value)) throw new Error(`${label} must not point into a temporary directory: ${value}`)
  }
  return true
}

export function assertDailyDesktopHome({ home, dailyHome = dailyDesktopHome() } = {}) {
  if (typeof home !== 'string' || !home.trim()) throw new Error('home is required for the daily desktop shortcut')
  const target = resolve(home)
  const daily = resolve(dailyHome)
  if (!pathsEqual(target, daily)) {
    throw new Error(`The physical desktop shortcut may only use the daily DSH_HOME ${daily}; refusing ${target}.`)
  }
  return target
}
