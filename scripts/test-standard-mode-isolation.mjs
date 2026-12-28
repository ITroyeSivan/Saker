import './test-home-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply as applySkillRegistry, bundledSkills } from '../lib/skill-registry.js'
import { RULES, computeDeny, enabledRules } from '../plugins/dsh-tool-scope/lib/rules.js'
import { TOOL_DEFS } from '../plugins/dsh-scanner-tools/lib/registry.js'
import { materializePresetValue } from '../lib/preset-materialize.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let failed = 0
function test(name, run) {
  try {
    run()
    console.log('ok   ' + name)
  } catch (error) {
    failed += 1
    console.log('FAIL ' + name + ': ' + (error.stack || error.message))
  }
}

function pluginRegisteredTools() {
  const names = new Set()
  const pluginsDir = path.join(ROOT, 'plugins')
  for (const plugin of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!plugin.isDirectory()) continue
    const lib = path.join(pluginsDir, plugin.name, 'lib')
    if (!fs.existsSync(lib)) continue
    const walk = directory => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          walk(file)
          continue
        }
        if (!/\.(?:js|mjs)$/.test(entry.name)) continue
        const source = fs.readFileSync(file, 'utf8')
        for (const match of source.matchAll(/ctx\.tools\.register\s*\([\s\S]{0,4000}?name\s*:\s*["']([A-Za-z0-9_]+)["']/g)) {
          names.add(match[1])
        }
      }
    }
    walk(lib)
  }
  return names
}

const scannerNames = [
  'nuclei_scan', 'httpx_probe', 'ffuf_fuzz', 'tls_probe', 'asset_ingest',
  'ad_export_ingest', 'js_deobfuscate', 'version_reproduce', 'oob_probe',
  ...Object.values(TOOL_DEFS).map(definition => definition.name),
]
const mcpNames = ['mcp_search', 'mcp_call', 'mcp__lab__ping']
const sakerTools = [...new Set([...pluginRegisteredTools(), ...scannerNames, ...mcpNames])].sort()
const hostTools = [
  'apply_patch', 'ask_user_question', 'create_goal', 'cua_run_code', 'edit', 'get_goal',
  'glob', 'grep', 'list_agents', 'present', 'pwsh', 'read', 'send_message', 'skill',
  'subagent', 'todo_write', 'update_goal', 'web_fetch', 'write',
]

test('共享安全技能只由 Saker 预设挂载，不注册进宿主全局技能目录', () => {
  const registered = new Map()
  const dispose = applySkillRegistry({
    skills: {
      register(skill) {
        registered.set(skill.name, skill)
        return () => registered.delete(skill.name)
      },
    },
  })
  assert.equal(registered.size, 0, `全局技能注册泄漏 ${registered.size} 条：${[...registered.keys()].join(', ')}`)
  if (typeof dispose === 'function') dispose()
  assert.ok(bundledSkills().length > 0, '共享技能清单应继续可供构建和检查使用')
  for (const preset of ['pentest', 'code-audit', 'ctf-solver']) {
    const config = fs.readFileSync(path.join(ROOT, 'preset', preset, 'agent.patch.yml'), 'utf8')
    assert.ok(config.includes('../../shared/skills/'), `${preset} 必须通过自身 skill-filesystem 挂载共享技能`)
  }
})

test('标准模式隐藏全部 Saker 安全工具而保留宿主原生工具', () => {
  const known = [...sakerTools, ...hostTools]
  const standard = computeDeny('standard', known, enabledRules())
  const missing = sakerTools.filter(name => !standard.includes(name))
  assert.deepEqual(missing, [], `标准模式仍暴露 Saker 工具：${missing.join(', ')}`)
  assert.deepEqual(hostTools.filter(name => standard.includes(name)), [],
    '标准模式不得误隐藏宿主原生工具')
})

test('空模式标识按标准模式同样隐藏 Saker 工具', () => {
  const known = [...sakerTools, ...hostTools]
  const hidden = computeDeny('', known, enabledRules())
  const missing = sakerTools.filter(name => !hidden.includes(name))
  assert.deepEqual(missing, [], `未知/空模式仍暴露 Saker 工具：${missing.join(', ')}`)
})

test('Saker 三种安全模式仍可保留自身全部工具声明', () => {
  const rule = RULES.find(item => item.id === 'saker-standard' || item.id === 'saker-only')
  assert.ok(rule, '缺 Saker 插件工具模式隔离规则')
  for (const mode of ['pentest', 'code-audit', 'ctf-solver']) {
    assert.equal(computeDeny(mode, sakerTools, [rule]).length, 0,
      `${mode} 不应被插件隔离规则误隐藏`)
  }
})

test('预设表达式中的 baseUrl 不被 ctx.baseUrl 遮蔽，技能目录真实存在', () => {
  const presetUrl = new URL('../preset/pentest/', import.meta.url).href
  const fakeCtx = { baseUrl: new URL('../', import.meta.url).href }
  const result = materializePresetValue({
    customSkillDirs: [
      { __jsExpr: "process.getBuiltinModule('node:url').fileURLToPath(new URL('skills/', baseUrl))" },
      { __jsExpr: "(() => { const f = process.getBuiltinModule('node:fs'); const u = process.getBuiltinModule('node:url'); const d = f.realpathSync(u.fileURLToPath(new URL('.', baseUrl))); return u.fileURLToPath(new URL('../../shared/skills/', u.pathToFileURL(d + '/'))); })()" },
    ],
  }, presetUrl, fakeCtx)
  assert.ok(result.customSkillDirs[0].endsWith(`${path.sep}preset${path.sep}pentest${path.sep}skills${path.sep}`),
    `预设技能路径错误：${result.customSkillDirs[0]}`)
  assert.ok(result.customSkillDirs[1].endsWith(`${path.sep}shared${path.sep}skills${path.sep}`),
    `共享技能路径错误：${result.customSkillDirs[1]}`)
  assert.equal(fs.existsSync(path.join(result.customSkillDirs[0], 'pentest-playbook', 'SKILL.md')), true)
  assert.equal(fs.existsSync(path.join(result.customSkillDirs[1], 'browser-recon', 'SKILL.md')), true)
})

if (failed) {
  console.error(`${failed} standard mode isolation test(s) failed`)
  process.exitCode = 1
}
