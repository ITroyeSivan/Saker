import assert from 'node:assert/strict'
import fs from 'node:fs'

const source = fs.readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')

assert.match(
  source,
  /require\(["']react-dom["']\)/,
  'session ledger must load react-dom so its floating panel can leave the clipped conversation header',
)
assert.match(
  source,
  /ReactDOM\.createPortal\([\s\S]{0,120},\s*document\.body\s*\)/,
  'session ledger must portal its fixed dialog to document.body instead of rendering inside the clipped header slot',
)
console.log('ok   session ledger loads react-dom and portals its dialog to document.body')

const begin = '// SAKER-LEDGER-LAYOUT-BEGIN'
const end = '// SAKER-LEDGER-LAYOUT-END'
const beginAt = source.indexOf(begin)
const endAt = source.indexOf(end)
assert.ok(beginAt >= 0 && endAt > beginAt, 'session ledger layout helper must be present')
const helperSource = source.slice(beginAt + begin.length, endAt).trim()
const layout = new Function(`return (${helperSource})`)()

const stable = layout({
  innerWidth: 1279,
  innerHeight: 820,
  sidebarRight: 272,
  tabsBottom: 115.25,
  contentRect: { left: 280, right: 1279, top: 116, bottom: 820, width: 999, height: 704 },
})
assert.ok(stable.left >= 280, `dialog must stay right of the 272px host sidebar: ${JSON.stringify(stable)}`)
assert.ok(stable.left + stable.width <= 1271, `dialog must fit inside the viewport: ${JSON.stringify(stable)}`)
assert.ok(stable.width >= 800 && stable.height >= 600, `dialog must retain readable size: ${JSON.stringify(stable)}`)
assert.ok(stable.top >= 115 && stable.top + stable.height <= 812, `dialog must stay below the host tabs: ${JSON.stringify(stable)}`)
console.log('ok   session ledger layout stays inside the central column beside the host sidebar')

const fullFrameFallback = layout({
  innerWidth: 1279,
  innerHeight: 820,
  sidebarRight: 272,
  tabsBottom: 115,
  contentRect: { left: 0, right: 1279, top: 0, bottom: 820, width: 1279, height: 820 },
})
assert.ok(
  fullFrameFallback.left >= 280,
  `a full-window fallback must still leave the host sidebar uncovered: ${JSON.stringify(fullFrameFallback)}`,
)
assert.ok(
  fullFrameFallback.left + fullFrameFallback.width <= 1271,
  `a full-window fallback must stay within the central column: ${JSON.stringify(fullFrameFallback)}`,
)
console.log('ok   full-frame fallback still leaves the host sidebar uncovered')

const collapsedSidebar = layout({
  innerWidth: 1280,
  innerHeight: 800,
  sidebarRight: 0,
  tabsBottom: 80,
  contentRect: null,
})
assert.equal(collapsedSidebar.left, 8)
assert.ok(collapsedSidebar.width >= 320 && collapsedSidebar.height >= 280)
console.log('ok   collapsed-sidebar fallback remains usable')
