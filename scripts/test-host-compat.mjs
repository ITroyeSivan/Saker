import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertHostNode, assertSupportedHost, compareVersions, hostNodeRequirement } from './lib/host-compat.mjs'

let failed = 0
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
function test(name, fn) {
  try { fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) }
}

test('版本比较区分 RC 与正式版', () => {
  assert.equal(compareVersions('0.3.0-rc.1', '0.3.0-rc.1'), 0)
  assert.equal(compareVersions('0.3.0-rc.1', '0.3.0'), -1)
  assert.equal(compareVersions('0.3.0', '0.3.0-rc.1'), 1)
  assert.equal(compareVersions('24.22.3', '24.22.2'), 1)
  assert.equal(compareVersions('26.13.1', '26.13.0'), 1)
})

test('0.3.0-rc.1 使用新的两条支持线', () => {
  const requirement = hostNodeRequirement('0.3.0-rc.1')
  assert.deepEqual(requirement.lines, [
    { major: 24, minimum: '24.22.3' },
    { major: 26, minimum: '26.13.1' },
  ])
})

test('0.3.0-rc.1 接受 24.22.3 与 26.13.1', () => {
  assert.equal(assertHostNode('0.3.0-rc.1', '24.22.3').nodeVersion, '24.22.3')
  assert.equal(assertHostNode('0.3.0', '26.13.1').nodeVersion, '26.13.1')
})

test('0.3.0-rc.1 拒绝 24.20.0、24.22.2 和 26.12.0', () => {
  for (const version of ['24.20.0', '24.22.2', '26.12.0']) {
    assert.throws(() => assertHostNode('0.3.0-rc.1', version), /低于|不支持/)
  }
})

test('0.2.x 保留 24.9.0 下限', () => {
  assert.equal(assertHostNode('0.2.2-rc.5', '24.20.0').nodeVersion, '24.20.0')
  assert.throws(() => assertHostNode('0.2.2-rc.5', '24.8.0'), /低于/)
})

test('0.3.0-rc.1 已验证，正式 0.3.0 不按 RC 推断为已支持', () => {
  assert.equal(assertSupportedHost('0.3.0-rc.1'), '0.3.0-rc.1')
  assert.throws(() => assertSupportedHost('0.3.0'), error => error.code === 'HOST_VERSION_UNVERIFIED')
})

test('0.3.0-rc.2、rc.3 与 rc.4 在授权官方桌面验收声明后受支持，后续未知 RC 与正式版仍拒绝', () => {
  assert.equal(assertSupportedHost('0.3.0-rc.2'), '0.3.0-rc.2')
  assert.equal(assertHostNode('0.3.0-rc.2', '24.22.3').nodeVersion, '24.22.3')
  assert.equal(assertSupportedHost('0.3.0-rc.3'), '0.3.0-rc.3')
  assert.equal(assertHostNode('0.3.0-rc.3', '24.22.3').nodeVersion, '24.22.3')
  assert.equal(assertSupportedHost('0.3.0-rc.4'), '0.3.0-rc.4')
  assert.equal(assertHostNode('0.3.0-rc.4', '24.22.3').nodeVersion, '24.22.3')
  assert.throws(() => assertSupportedHost('0.3.0-rc.5'), error => error.code === 'HOST_VERSION_UNVERIFIED')
  assert.throws(() => assertSupportedHost('0.3.0'), error => error.code === 'HOST_VERSION_UNVERIFIED')
})

test('11 个交付包声明 rc.4，MCP 与配置包的相关 peer 范围包含 rc.4', () => {
  const packageFiles = [
    'package.json',
    'plugins/dsh-hunter/package.json',
    'plugins/dsh-mcp-studio/package.json',
    'plugins/dsh-mode-group/package.json',
    'plugins/dsh-redteam-results/package.json',
    'plugins/dsh-scanner-tools/package.json',
    'plugins/dsh-sec-config/package.json',
    'plugins/dsh-semgrep-audit/package.json',
    'plugins/dsh-skill-browse/package.json',
    'plugins/dsh-tool-scope/package.json',
    'plugins/dsh-trace-vault/package.json',
  ]
  assert.equal(packageFiles.length, 11)
  for (const relative of packageFiles) {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'))
    assert.ok(String(manifest.engines && manifest.engines.dsh || '').split(/\s*\|\|\s*/).includes('0.3.0-rc.4'),
      relative + ' engines.dsh must declare exact rc.4')
  }
  const mcp = JSON.parse(fs.readFileSync(path.join(root, 'plugins/dsh-mcp-studio/package.json'), 'utf8'))
  const config = JSON.parse(fs.readFileSync(path.join(root, 'plugins/dsh-sec-config/package.json'), 'utf8'))
  for (const name of ['@deepseek-ai/dsh-mcp-client', '@deepseek-ai/dsh-settings']) {
    assert.ok(String(mcp.peerDependencies && mcp.peerDependencies[name] || '').includes('0.3.0-rc.4'),
      'MCP peer range must include rc.4: ' + name)
  }
  assert.ok(String(config.peerDependencies && config.peerDependencies['@deepseek-ai/dsh-settings'] || '').includes('0.3.0-rc.4'),
    'config settings peer range must include rc.4')
})

process.exitCode = failed ? 1 : 0
