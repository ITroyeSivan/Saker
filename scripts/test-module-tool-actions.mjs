import './test-home-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-module-tool-'))
process.env.DSH_HOME = home
const tools = new Map()
const disposers = []
let failures = 0
const test = async (name, work) => {
  try { await work(); console.log('ok   ' + name) }
  catch (error) { failures += 1; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) }
}

try {
  const { apply } = await import('../plugins/dsh-redteam-results/lib/index.js')
  apply({
    tools: { register: tool => tools.set(tool.name, tool), guard() {} },
    webServer: { register: () => () => {} },
    effect: work => { const dispose = work(); if (typeof dispose === 'function') disposers.push(dispose) },
  })
  const tool = tools.get('saker_test_module')
  assert.ok(tool)
  const exec = { agent: { session: { id: 'module-tool-session', header: { agentPreset: 'pentest' } } } }

  await test('module tool exposes deterministic evaluation and saved case actions', async () => {
    for (const action of ['evaluate', 'save_case', 'list_cases', 'get_case']) {
      assert.ok(tool.parameters.action.enum.includes(action), 'missing action ' + action)
    }
  })

  await test('module describe exposes parameter schema and local evaluator support', async () => {
    const described = await tool.execute({ action: 'describe', document: JSON.stringify({ id: 'asset-discovery' }) }, exec)
    assert.equal(described.ok, true, described.error)
    assert.equal(described.module.localEvaluation.available, true)
    assert.equal(described.module.parameterSchema[0].key, 'fieldMap')
    assert.deepEqual(described.module.parameters, { fieldMap: {} })
  })

  await test('module evaluate uses the same deterministic rule engine as the workbench', async () => {
    const evaluated = await tool.execute({
      action: 'evaluate',
      document: JSON.stringify({
        moduleId: 'asset-discovery',
        input: {
          orgId: 'o', environment: 'prod', snapshotAt: '2026-06-01T00:00:00Z',
          deployments: [{ resourceId: 'R1', ownerId: 'A' }],
          registry: [{ resourceId: 'R1', ownerId: 'A', validFrom: '2026-01-01T00:00:00Z', validTo: '2027-01-01T00:00:00Z' }],
        },
      }),
    }, exec)
    assert.equal(evaluated.ok, true, evaluated.error)
    assert.equal(evaluated.result.summary.matched, 1)
    assert.equal(evaluated.result.ruleVersion, 'asset-discovery/1')
  })

  await test('model can save, list and reload the exact evaluation input', async () => {
    const input = {
      orgId: 'o', environment: 'prod', snapshotAt: '2026-06-01T00:00:00Z',
      deployments: [{ resourceId: 'R1', ownerId: 'A' }], registry: [],
    }
    const saved = await tool.execute({
      action: 'save_case',
      document: JSON.stringify({ moduleId: 'asset-discovery', name: 'synthetic missing registry', input }),
    }, exec)
    assert.equal(saved.ok, true, saved.error)
    assert.equal(saved.case.revision, 1)
    const listed = await tool.execute({
      action: 'list_cases', document: JSON.stringify({ moduleId: 'asset-discovery' }),
    }, exec)
    assert.equal(listed.cases.length, 1)
    assert.equal(listed.cases[0].stale, false)
    const loaded = await tool.execute({
      action: 'get_case', document: JSON.stringify({ id: saved.case.id }),
    }, exec)
    assert.equal(loaded.recomputed.summary.matched, 0)
    assert.equal(loaded.recomputed.summary.missing_registry, 1)
  })
} finally {
  for (const dispose of disposers.reverse()) await dispose()
  fs.rmSync(home, { recursive: true, force: true })
}

if (failures) process.exitCode = 1
