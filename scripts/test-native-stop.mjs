import assert from 'node:assert/strict'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import {
  startTaskPolicy, readTaskPolicy, updateTaskProgress, resumeTurnEndedTask,
  pauseTaskPolicy, taskExecutionGuard, taskPolicyStatus,
} from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { pauseRootForNativeStop } from '../plugins/dsh-redteam-results/lib/native-stop.js'

const store = openStore(':memory:')
let failed = 0
const test = (name, fn) => { try { fn(); console.log('ok   ' + name) } catch (error) { failed++; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) } }

test('an aborted native turn pauses the managed root and records the host signal', () => {
  startTaskPolicy(store, 'native-stop', { mode: 'regular', target: 'https://native.test', budget: { toolCalls: 10 } })
  const paused = pauseRootForNativeStop(store, 'native-stop')
  assert.equal(paused.blocker.code, 'needs-user')
  assert.match(paused.blocker.evidence, /turn-stopping/)
  assert.equal(paused.cancelled, false)
  assert.equal(pauseRootForNativeStop(store, 'native-stop'), null, 'a second stop must not overwrite the first blocker')
})

test('native stop does not pause a child purpose policy or an already cancelled root', () => {
  startTaskPolicy(store, 'native-child', { mode: 'regular', target: 'https://native.test', purposeTask: true, parentSession: 'native-stop', budget: { toolCalls: 5 } })
  assert.equal(pauseRootForNativeStop(store, 'native-child'), null)
  startTaskPolicy(store, 'native-cancelled', { mode: 'regular', target: 'https://native.test', budget: { toolCalls: 5 } })
  updateTaskProgress(store, 'native-cancelled', { cancelled: true })
  assert.equal(pauseRootForNativeStop(store, 'native-cancelled'), null)
  assert.equal(readTaskPolicy(store, 'native-cancelled').blocker, undefined)
})

test('a real user follow-up resumes a native stop without resetting scope or usage', () => {
  const before = startTaskPolicy(store, 'native-user-resume', {
    mode: 'regular', target: 'https://native.test', budget: { toolCalls: 3 },
  })
  const paused = pauseRootForNativeStop(store, 'native-user-resume')
  assert.equal(paused.blocker.source, 'host-user-stop')
  assert.match(taskExecutionGuard(store, 'native-user-resume', 'pwsh', Date.now(), { args: { command: 'node check.mjs' } }), /任务已停止/)

  const resumed = resumeTurnEndedTask(store, 'native-user-resume', 'user-message')
  assert.equal(resumed?.continued, true)
  assert.equal(resumed?.resumedFrom, 'host-user-stop')
  const after = readTaskPolicy(store, 'native-user-resume')
  assert.equal(after.blocker, undefined)
  assert.equal(after.stopRequest, undefined)
  assert.equal(after.cancelled, false)
  assert.equal(after.target, before.target)
  assert.deepEqual(after.budget, before.budget)
  assert.deepEqual(after.used, before.used)
  assert.equal(after.policyRev, paused.policyRev + 1)
  assert.equal(after.blockerHistory.length, 1)
  assert.equal(after.blockerHistory[0].source, 'host-user-stop')
  assert.match(after.blockerHistory[0].resolution, /用户在同一会话发送新消息/)
  assert.notEqual(after.needsBaselineRecheck, true, '原生停止不是访问失败，不应强制基线复查')
  assert.equal(taskPolicyStatus(store, 'native-user-resume').stopped, false)
  assert.equal(taskExecutionGuard(store, 'native-user-resume', 'pwsh', Date.now(), {
    args: { command: 'node check.mjs' },
  }), undefined)
  assert.equal(resumeTurnEndedTask(store, 'native-user-resume'), null)
})

test('user follow-up does not clear permission blockers or an explicit cancellation', () => {
  startTaskPolicy(store, 'native-login-blocked', {
    mode: 'regular', target: 'https://native.test', budget: { toolCalls: 3 },
  })
  pauseTaskPolicy(store, 'native-login-blocked', {
    code: 'login-expired', reason: '登录已过期', evidence: 'synthetic 401',
  }, 'host-observation')
  assert.equal(resumeTurnEndedTask(store, 'native-login-blocked'), null)
  assert.equal(readTaskPolicy(store, 'native-login-blocked').blocker.code, 'login-expired')

  startTaskPolicy(store, 'native-stop-wrong-code', {
    mode: 'regular', target: 'https://native.test', budget: { toolCalls: 3 },
  })
  pauseTaskPolicy(store, 'native-stop-wrong-code', {
    code: 'safety-policy', reason: '安全策略阻断', evidence: 'synthetic policy denial',
  }, 'host-user-stop')
  assert.equal(resumeTurnEndedTask(store, 'native-stop-wrong-code'), null)
  assert.equal(readTaskPolicy(store, 'native-stop-wrong-code').blocker.code, 'safety-policy')

  startTaskPolicy(store, 'native-cancelled-follow-up', {
    mode: 'regular', target: 'https://native.test', budget: { toolCalls: 3 },
  })
  updateTaskProgress(store, 'native-cancelled-follow-up', { cancelled: true })
  assert.equal(resumeTurnEndedTask(store, 'native-cancelled-follow-up'), null)
  assert.equal(readTaskPolicy(store, 'native-cancelled-follow-up').cancelled, true)
})

store.close()
if (failed) process.exitCode = 1
console.log(failed ? `${failed} native stop test(s) failed` : 'all native stop tests passed')
