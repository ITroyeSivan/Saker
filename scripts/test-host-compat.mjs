import assert from 'node:assert/strict'
import { assertHostNode, assertSupportedHost, compareVersions, hostNodeRequirement } from './lib/host-compat.mjs'

let failed = 0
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
