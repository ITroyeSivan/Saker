import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
const start = source.indexOf('function downloadHandoff() {')
const end = source.indexOf('var roots =', start)
assert(start >= 0 && end > start, 'downloadHandoff block must exist')
const block = source.slice(start, end)
assert.match(block, /handoffDownloadRef\.current/, 'double-download guard must exist')

function harness({ archive = 'AAEC', downloadThrows = false, apiReject = null } = {}) {
  const calls = { api: 0, downloads: 0, notices: [], busy: [] }
  const pending = []
  const ctx = {
    JSON, Error, String, Number, Array, Object, Promise,
    busy: '',
    handoff: { data: { snapshot: 'snapshot-1' }, rootId: 'ROOT', roundId: 'ROUND' },
    handoffDownloadRef: { current: false },
    handoffSeqRef: { current: 1 },
    rootId: 'ROOT',
    taskRoundId: 'ROUND',
    setBusy: value => { ctx.busy = value; calls.busy.push(value) },
    setHandoff: updater => { if (typeof updater === 'function') ctx.handoff = updater(ctx.handoff) },
    setNotice: value => calls.notices.push(value),
    wbErrorText: error => error?.message || String(error),
    downloadArchive: () => {
      calls.downloads += 1
      if (downloadThrows) throw new Error('disk full')
    },
    api: (endpoint, payload) => {
      calls.api += 1
      calls.payload = payload
      if (apiReject) return Promise.reject(apiReject)
      return new Promise(resolve => pending.push({ resolve }))
    },
  }
  vm.createContext(ctx)
  vm.runInContext(block + '\nthis.downloadHandoff = downloadHandoff;', ctx)
  return { ctx, calls, pending }
}

const first = harness()
first.ctx.downloadHandoff()
first.ctx.downloadHandoff()
assert.equal(first.calls.api, 1, 'a double click must issue one download request')
first.pending[0].resolve({ ok: true, filename: 'report.zip', archive: 'AAEC' })
await new Promise(resolve => setImmediate(resolve))
assert.equal(first.calls.downloads, 1, 'a double click must save one artifact')
assert.equal(first.ctx.handoffDownloadRef.current, false, 'the guard must reset after the save')

const writeFailure = harness({ downloadThrows: true })
writeFailure.ctx.downloadHandoff()
writeFailure.pending[0].resolve({ ok: true, filename: 'report.zip', archive: 'AAEC' })
await new Promise(resolve => setImmediate(resolve))
assert.equal(writeFailure.calls.downloads, 1)
assert.match(String(writeFailure.calls.notices.at(-1) || ''), /报告包未保存/)
assert.equal(writeFailure.ctx.handoff.data.snapshot, 'snapshot-1', 'a failed save must keep the preview for a retry')

const stale = harness({ apiReject: new Error('导出内容已变化') })
stale.ctx.downloadHandoff()
await new Promise(resolve => setImmediate(resolve))
assert.equal(stale.calls.downloads, 0, 'a stale preview must not write a file')
assert.equal(stale.ctx.handoff.stale, true, 'a stale preview must be marked for refresh')
assert.match(String(stale.calls.notices.at(-1) || ''), /刷新预览/)
console.log('ok   C14 download double-click, write failure and stale preview stay non-destructive')
