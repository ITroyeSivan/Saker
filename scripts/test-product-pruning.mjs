import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync, copyFileSync, readdirSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join, resolve, sep } from 'node:path'
import { productPluginDirectories, RETIRED_PLUGINS, installedRetiredPlugins, retireInstalledPlugins } from './lib/product-plugins.mjs'
const root = fileURLToPath(new URL('../', import.meta.url))
const dirs = productPluginDirectories(root)
const names = dirs.map(dir => JSON.parse(readFileSync(join(root, 'plugins', dir, 'package.json'))).name)
assert(!names.some(name => RETIRED_PLUGINS.includes(name)))
assert(!names.includes('@dsh-external/dsh-refusal-guard'))
assert(!names.includes('@dsh-external/dsh-knowledge-hub') && !names.includes('@dsh-external/dsh-nday-hunter'))
assert(names.includes('@dsh-external/dsh-hunter') && names.includes('@dsh-external/dsh-scanner-tools'))
console.log('ok   product selection retires knowledge/Nday catalogs and preserves direct asset/scanner tools')
const temporary = mkdtempSync(join(resolve(root, '../_ref/tmp'), 'product-pruning-'))
try {
  const manifestPath = join(temporary, 'package.json')
  const retained = { dependencies: { 'user-plugin': '1.0.0' }, dsh: { profile: { bundles: ['user-plugin'], config: { mcp: { burp: { enabled: true } } } } } }
  const old = structuredClone(retained)
  old.dependencies[RETIRED_PLUGINS[0]] = 'file:old.tgz'
  old.dsh.profile.bundles.push(...RETIRED_PLUGINS)
  writeFileSync(manifestPath, JSON.stringify(old))
  assert.deepEqual(installedRetiredPlugins(old), RETIRED_PLUGINS)
  assert.throws(() => retireInstalledPlugins(manifestPath, () => {}), /remain/)
  let calls = 0
  assert.deepEqual(retireInstalledPlugins(manifestPath, args => {
    calls++
    assert.deepEqual(args, ['plugin', '--profile', 'desktop', 'remove', ...RETIRED_PLUGINS])
    writeFileSync(manifestPath, JSON.stringify(retained))
  }), RETIRED_PLUGINS)
  assert.equal(calls, 1)
  assert.deepEqual(JSON.parse(readFileSync(manifestPath)), retained)
  retireInstalledPlugins(manifestPath, () => { throw Error('Unexpected removal') })
  console.log('ok   migration checks actual removal, preserves unrelated configuration and is idempotent')
} finally { rmSync(temporary, { recursive: true, force: true }) }
for (const file of ['pack-all.mjs', 'install-all.mjs', 'install-desktop.mjs', 'pack-desktop-release.mjs']) {
  assert.match(readFileSync(join(root, 'scripts', file), 'utf8'), /productPluginDirectories\(root\)/)
}
const installerSource = readFileSync(join(root, 'scripts', 'install-desktop.mjs'), 'utf8')
assert.match(installerSource, /--profile/, 'installer exposes explicit profile selection')
assert.match(installerSource, /profileIndex < 0 \? 'desktop'/, 'plugin management still defaults to desktop')
console.log('ok   every production build, installer and delivery uses one selection')
for (const file of ['plugins/dsh-redteam-results/lib/index.js', 'plugins/dsh-stage-gate/lib/index.js', 'plugins/dsh-route-boost/lib/scope.mjs']) {
  assert.doesNotMatch(readFileSync(join(root, file), 'utf8'), /import\([^\n]*dsh-attack-atlas/)
}
assert.doesNotMatch(readFileSync(join(root, 'plugins/dsh-redteam-results/lib/index.js'), 'utf8'), /name:\s*"redteam_chain_reconcile"/)
assert.doesNotMatch(readFileSync(join(root, 'plugins/dsh-hunter/lib/client.js'), 'utf8'), /name:\s*"conversation.view"/)
for (const file of ['preset/code-audit/opening.md','preset/ctf-solver/opening.md','preset/code-audit/skills/audit-playbook/SKILL.md','preset/ctf-solver/skills/ctf-playbook/SKILL.md','plugins/dsh-route-boost/lib/index.js']) {
  assert.doesNotMatch(readFileSync(join(root, file), 'utf8'), /campaign_idea_|campaign-memory|redteam_coverage_|redteam_atlas_target/)
}
const retiredHarness = /subagent_(?:codex|claude_code)|provider:\s*(?:codex|claude-code)/
const agentContexts = []
for (const preset of readdirSync(join(root, 'preset'), { withFileTypes: true })) {
  if (!preset.isDirectory()) continue
  for (const name of ['agent.cordis.yml', 'agent.patch.yml', 'opening.md']) {
    const file = join(root, 'preset', preset.name, name)
    if (existsSync(file)) agentContexts.push(file)
  }
}
agentContexts.push(join(root, 'shared/refs/finding-fields.md'))
for (const file of agentContexts) {
  assert.doesNotMatch(readFileSync(file, 'utf8'), retiredHarness, `${file} must not expose retired external subagent providers`)
}
console.log('ok   preset openings and agent compositions expose only DSH native subagents')
// v6 第 13 节：公开文案里不得再宣传已退出的「方法编排」页与「测试模块」选择器
// （产品里只剩模型可读的方法库；设置页与聊天工具栏都没有这两个入口）。
for (const file of ['README.md', 'docs/getting-started.md', 'docs/features.md', 'plugins/dsh-method-stack/README.md']) {
  const text = readFileSync(join(root, file), 'utf8')
  assert.doesNotMatch(text, /方法编排/, file + ' 不应再宣传方法编排')
  assert.doesNotMatch(text, /测试模块/, file + ' 不应再宣传测试模块选择器')
}
console.log('ok   runtime links, obsolete chat tab and published prompt requirements are removed')
// 公开文案的版本号必须与 package.json 一致：README 曾写 0.4.103 而实际已经是 0.4.105。
const rootVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const readmeVersion = /当前版本\s*\*\*([0-9][^*]*)\*\*/.exec(readFileSync(join(root, 'README.md'), 'utf8'))?.[1]?.trim()
assert.equal(readmeVersion, rootVersion, 'README 的“当前版本”必须与 package.json 一致')
const guideVersion = /当前版本：Saker\s*\*\*([0-9][^*]*)\*\*/.exec(readFileSync(join(root, 'docs/getting-started.md'), 'utf8'))?.[1]?.trim()
assert.equal(guideVersion, rootVersion, 'getting-started 的“当前版本”必须与 package.json 一致')
for (const file of ['README.md', 'docs/getting-started.md']) {
  const text = readFileSync(join(root, file), 'utf8')
  assert.doesNotMatch(text, /redteam 成果/, file + ' 不应再使用旧入口名“redteam 成果”')
}
const gettingStarted = readFileSync(join(root, 'docs/getting-started.md'), 'utf8')
const features = readFileSync(join(root, 'docs/features.md'), 'utf8')
assert.match(gettingStarted, /工作方式 \/ 状态 \/ 提示词模板/, 'getting-started 必须描述当前单条操作栏入口')
assert.match(gettingStarted, /附件直接使用输入框左下角的添加按钮/, '附件入口必须回到宿主原生添加按钮')
assert.doesNotMatch(gettingStarted, /更多 → 设置|Saker 会话设置/, 'getting-started 不得恢复已删除的会话设置或更多菜单路径')
assert.match(features, /\| \*\*Web 安全测试\*\* \|/, 'features 必须描述 Web 安全测试入口')
assert.match(features, /\| \*\*通用对话\*\* \|/, 'features 必须描述通用对话入口')
assert.match(features, /使用 dsh 原生设置/, 'features 必须说明会话默认值来自 dsh 原生设置')
assert.doesNotMatch(features, /Saker 会话设置/, 'features 不得重新宣传第二套会话设置')
assert.doesNotMatch(gettingStarted, /提示词模板 \/ 添加测试资料 \/ 测试设置/, '不得恢复旧工具栏名称')
console.log('ok   published version and entry names match the shipped product')
const docFixture = mkdtempSync(join(resolve(root, '../_ref/tmp'), 'product-doc-check-'))
try {
  const copy = rel => { mkdirSync(join(docFixture, rel, '..'), { recursive: true }); copyFileSync(join(root, rel), join(docFixture, rel)) }
  for (const rel of ['package.json', 'README.md', 'docs/plugin-list.md', 'docs/getting-started.md', 'scripts/check-doc-plugins.mjs', 'scripts/lib/product-plugins.mjs']) copy(rel)
  for (const dir of readdirSync(join(root, 'plugins')).filter(name => name.startsWith('dsh-'))) copy('plugins/' + dir + '/package.json')
  const check = () => spawnSync(process.execPath, ['scripts/check-doc-plugins.mjs'], { cwd: docFixture, env: process.env, encoding: 'utf8' })
  const good = check(); assert.equal(good.status, 0, good.stdout + good.stderr); assert.match(good.stdout, new RegExp(`实际插件数：${dirs.length}`))
  const script = join(docFixture, 'scripts/check-doc-plugins.mjs'), current = readFileSync(script, 'utf8')
  writeFileSync(script, current.replaceAll('productPluginDirectories(ROOT)', "readdirSync(join(ROOT, 'plugins')).sort()"))
  const old = check(); assert.notEqual(old.status, 0); assert.match(old.stdout, /表格缺少 dsh-attack-atlas, dsh-auto-advance, dsh-campaign-memory, dsh-ctf-observer, dsh-method-stack, dsh-product-subagents, dsh-refusal-guard, dsh-route-boost, dsh-sec-enforce, dsh-session-pulse, dsh-stage-gate, dsh-webshell-mgr/)
  console.log('ok   documentation checker accepts shipped selection and restoring retired counting fails behaviorally')
} finally { assert(docFixture.startsWith(resolve(root, '../_ref/tmp') + sep)); rmSync(docFixture, { recursive: true, force: true }) }
