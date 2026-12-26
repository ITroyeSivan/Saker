import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'src', 'client', 'index.js'), 'utf8')
const start = source.indexOf('function SakerKnowledgePage(')
const end = source.indexOf('\nfunction SakerFindingsTable(', start)
assert.ok(start > 0 && end > start, 'SakerKnowledgePage must be present')
const code = source.slice(start, end)

const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false) })
function walk(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children || []) walk(child, predicate, out)
  return out
}
const text = node => typeof node === 'string' ? node : node && typeof node === 'object' ? (node.children || []).map(text).join('') : ''
const ctx = vm.createContext({
  h, React: {}, console, Promise, JSON, Date, Math, Number, String, Array, Object, Set, Map, Error,
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: initial => ({ current: initial }),
  useEffect: () => {},
  api: () => Promise.resolve({ ok: true, rows: [], bundleCount: 0, publicCount: 0, projectCount: 0 }),
  wbTime: value => String(value || ''),
  wbErrorText: error => String(error?.message || error || ''),
  knowledgeTypeLabel: () => '资料',
  SakerSettingsHeader: props => ({ type: 'header', props, children: [props.title || ''] }),
  SakerQueryError: () => null,
  sakerMarkdownPreview: value => value,
})
vm.runInContext(code, ctx)
const tree = ctx.SakerKnowledgePage({ settingsMode: true, rootId: 'session-demo', sessionLabel: 'demo', scopeReady: true })
assert.ok(tree && tree.type === 'section', 'knowledge settings page must render a section')
const tabs = walk(tree, node => node.type === 'button' && node.props.role === 'tab').map(text)
assert.deepEqual(tabs, ['随包资料', '本机历史资料', '公共导入', '当前项目', '交接文档'])
const textContent = text(tree)
assert.ok(textContent.includes('随包资料'))
assert.ok(textContent.length > 0)
console.log('ok   knowledge settings page renders four source tabs plus handoff documents without ReferenceError')
