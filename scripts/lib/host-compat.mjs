// Host and embedded-runtime compatibility for the official dsh Desktop.
//
// dsh 0.3.0 moved its supported Node lines. The package `engines.node` field
// describes the repository toolchain, not the runtime embedded in a particular
// Desktop build, so the installer checks both values before touching a profile.

export const VERIFIED_DSH_VERSIONS = Object.freeze([
  '0.2.0-rc.2', '0.2.1-rc.2', '0.2.1-rc.5',
  '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4',
])

export function assertSupportedHost(hostVersion) {
  const host = String(hostVersion || '').trim()
  if (!VERIFIED_DSH_VERSIONS.includes(host)) {
    throw Object.assign(new Error(
      `Desktop ${host || '未知'} 尚未列入已验证宿主清单；不要按相近版本推断已支持`), {
      code: 'HOST_VERSION_UNVERIFIED',
    })
  }
  return host
}

function parseVersion(value) {
  const raw = String(value || '').trim().replace(/^v/, '')
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(raw)
  if (!match) throw new Error(`无法识别版本号：${value}`)
  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split('.') : [],
    raw,
  }
}

function comparePrerelease(left, right) {
  if (!left.length && !right.length) return 0
  if (!left.length) return 1
  if (!right.length) return -1
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const a = left[i]
    const b = right[i]
    if (a === undefined) return -1
    if (b === undefined) return 1
    const an = /^\d+$/.test(a)
    const bn = /^\d+$/.test(b)
    if (an && bn) {
      const diff = Number(a) - Number(b)
      if (diff) return diff < 0 ? -1 : 1
      continue
    }
    if (an !== bn) return an ? -1 : 1
    if (a !== b) return a < b ? -1 : 1
  }
  return 0
}

export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (let i = 0; i < 3; i += 1) {
    if (a.parts[i] !== b.parts[i]) return a.parts[i] < b.parts[i] ? -1 : 1
  }
  return comparePrerelease(a.prerelease, b.prerelease)
}

export function hostNodeRequirement(hostVersion) {
  const host = String(hostVersion || '').trim()
  if (!host) throw new Error('无法确认 dsh Desktop 版本；未执行安装')
  if (compareVersions(host, '0.3.0-rc.1') >= 0) {
    return {
      hostVersion: host,
      lines: [
        { major: 24, minimum: '24.22.3' },
        { major: 26, minimum: '26.13.1' },
      ],
      label: 'dsh 0.3.0 及以上的 Node 24.22.3 / Node 26.13.1 支持线',
    }
  }
  return {
    hostVersion: host,
    lines: [{ major: 24, minimum: '24.9.0' }],
    label: 'dsh 0.2.x 的 Node 24.9.0 下限',
  }
}

export function assertHostNode(hostVersion, nodeVersion) {
  const node = parseVersion(nodeVersion)
  const requirement = hostNodeRequirement(hostVersion)
  const line = requirement.lines.find(item => item.major === node.parts[0])
  if (!line) {
    throw Object.assign(new Error(
      `dsh ${requirement.hostVersion} 不支持内置 Node ${node.raw}；要求 ${requirement.label}`), {
      code: 'HOST_NODE_UNSUPPORTED',
      requirement,
    })
  }
  if (compareVersions(node.raw, line.minimum) < 0) {
    throw Object.assign(new Error(
      `dsh ${requirement.hostVersion} 的内置 Node ${node.raw} 低于 ${line.minimum}；要求 ${requirement.label}`), {
      code: 'HOST_NODE_UNSUPPORTED',
      requirement,
    })
  }
  return { ...requirement, nodeVersion: node.raw, line }
}
