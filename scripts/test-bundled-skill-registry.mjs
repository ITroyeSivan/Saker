import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { apply, bundledSkills, presetSkills } from '../lib/skill-registry.js'

const bundled = bundledSkills()
const names = bundled.map(skill => skill.name)
for (const name of names) {
  assert(!name.startsWith('pentest-'), `${name} leaked into the global prompt registry`)
}
assert(!names.includes('ctf-playbook'), 'ctf-playbook leaked into the global prompt registry')
const pentestNames = presetSkills('pentest').map(skill => skill.name)
for (const name of ['pentest-playbook', 'pentest-regular', 'pentest-nday', 'pentest-0day']) {
  assert(pentestNames.includes(name), `${name} missing from the pentest preset layer`)
}
assert(!pentestNames.includes('ctf-playbook'), 'ctf-playbook leaked into the pentest preset layer')
assert(!pentestNames.includes('pentest-campaign'), 'legacy campaign is a route alias, not a fourth mode')
assert.equal(new Set(names).size, names.length, 'duplicate shared skill names')
const registered = new Map()
const dispose = apply({ skills: { register(skill) {
  assert(!registered.has(skill.name), `duplicate registration ${skill.name}`)
  registered.set(skill.name, skill)
  return () => registered.delete(skill.name)
} } })
assert.equal(registered.size, 0, '安全技能不得注册进宿主全局菜单；应由三个 Saker 预设的 skill-filesystem 自行挂载')
if (typeof dispose === 'function') dispose()
for (const preset of ['pentest', 'code-audit', 'ctf-solver']) {
  const config = readFileSync(new URL(`../preset/${preset}/agent.patch.yml`, import.meta.url), 'utf8')
  assert(config.includes('../../shared/skills/'), `${preset} 必须挂载共享技能目录`)
}
console.log(`ok prompt skills bundled ${names.length}, global registration 0, preset mounts verified`)
