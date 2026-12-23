import assert from 'node:assert/strict'
import { openStore, registerFinding, updateFinding, getFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import {
  buildFindingTitle, formatFindingTitle, parseCvssV4Score, resolveReviewState, toFindingPresentation,
  findingsSummary, normalizeSourceKind,
} from '../plugins/dsh-redteam-results/lib/finding-presentation.js'
import {
  saveFindingName, saveFindingFormalReview, readFindingPresentationMeta, readFindingFormalReviews,
  attachFindingPresentations, findingPresentationDetail, writeFindingMeta,
} from '../plugins/dsh-redteam-results/lib/finding-presentation-store.js'
import { saveFindingNote } from '../plugins/dsh-redteam-results/lib/finding-notes.js'

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

await test('title formatter follows four-part name rules and never invents fields', () => {
  assert.equal(formatFindingTitle({ entity: '星河学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞', confirmed: true }),
    '星河学院-教务系统-成绩导出功能处存在信息泄露漏洞')
  assert.equal(formatFindingTitle({ entity: '星河学院', system: '云桥服务平台', location: '通知详情页', issueType: '信息泄露漏洞', confirmed: true }),
    '星河学院-云桥服务平台-通知详情页处存在信息泄露漏洞')
  assert.equal(formatFindingTitle({ entity: '星河学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞', confirmed: false }),
    '星河学院-教务系统-成绩导出功能处疑似存在信息泄露问题')
  assert.equal(formatFindingTitle({ entity: '星河学院', recordType: 'issue', reviewState: 'review' }),
    '星河学院-系统待补-位置待补-问题类型待补')
  assert.equal(formatFindingTitle({ entity: '示例项目', location: '报表模块', recordType: 'issue' }),
    '示例项目-系统待补-报表模块-问题类型待补')
  assert.equal(formatFindingTitle({ entity: '星河学院', system: '教务系统', location: '公告页', issueType: '', recordType: 'info' }),
    '星河学院-教务系统-公告页-信息记录')
  const fullInfo = formatFindingTitle({ entity: '星河学院', system: '教务系统', location: '公告页', issueType: '信息泄露', recordType: 'info' })
  assert.equal(fullInfo, '星河学院-教务系统-公告页-信息记录')
  assert.equal(formatFindingTitle({ entity: '星河学院', system: 'Cloud-API', location: '登录', issueType: 'SQL注入漏洞漏洞', confirmed: true }),
    '星河学院-Cloud-API系统-登录处存在SQL注入漏洞')
  assert.equal(formatFindingTitle({ entity: '星河学院', system: '教务系统', location: '成绩导出功能处', issueType: '信息泄露漏洞', reviewState: 'excluded' }),
    '星河学院-教务系统-成绩导出功能处-信息泄露')
  assert.equal(formatFindingTitle({ shortId: 'abc1234', findingId: 'finding-abc1234' }), '待整理记录 · bc1234')
  const malicious = formatFindingTitle({ entity: '星河学院\r\n<script>', system: '教务系统', location: '导出', issueType: 'XSS', confirmed: true })
  assert(!malicious.includes('\n') && !malicious.includes('\r'))
  assert.equal(buildFindingTitle({ title: '示例学院', findingId: 'pentest-9', reviewState: 'review' }).displayTitle, '待整理记录 · test-9')
  assert(!formatFindingTitle({ title: '高危 信息泄露', findingId: 'pentest-9', reviewState: 'review' }).includes('高危'))
  // T05: no duplicated suffix, preserve formal names with hyphens, and never
  // infer a unit/system from a filename or a raw title.
  assert.equal(formatFindingTitle({ entity: '星河学院', system: '教务系统', location: '导出处处', issueType: '信息泄露漏洞漏洞', confirmed: true }),
    '星河学院-教务系统-导出处存在信息泄露漏洞')
  assert.equal(formatFindingTitle({ entity: '星河学院', system: 'Cloud-API', location: '登录', issueType: 'SQL注入', confirmed: true }),
    '星河学院-Cloud-API系统-登录处存在SQL注入漏洞')
  assert.equal(formatFindingTitle({ entity: '星河学院', system: '云桥服务平台', location: '通知详情页', issueType: '越权漏洞', confirmed: false }),
    '星河学院-云桥服务平台-通知详情页处疑似存在越权问题')
  assert.equal(formatFindingTitle({ title: '教务处-成绩导出漏洞.pdf', findingId: 'pentest-77', reviewState: 'review' }),
    '待整理记录 · est-77')
  const controlTitle = formatFindingTitle({ entity: '星河\u0000学院', system: '教务\t系统', location: '导\r出', issueType: '信息\n泄露', confirmed: true })
  assert(!/[\u0000-\u001f\u007f]/.test(controlTitle))
  assert(controlTitle.includes('星河 学院-教务 系统-导 出处存在信息 泄露漏洞'))
})

await test('CVSS v4.0 score bands and invalid inputs (T03)', () => {
  const cases = [['0', 'none'], ['0.0', 'none'], ['0.1', 'low'], ['3.9', 'low'], ['4.0', 'medium'], ['6.9', 'medium'],
    ['7.0', 'high'], ['8.9', 'high'], ['9.0', 'critical'], ['10.0', 'critical']]
  for (const [score, severity] of cases) {
    const result = parseCvssV4Score(score)
    assert.equal(result.valid, true, score)
    assert.equal(result.derivedSeverity, severity, score)
  }
  for (const bad of ['', -1, 11, 'abc', '4.05', '7.55', 'NaN', null, undefined]) {
    assert.equal(parseCvssV4Score(bad).valid, false, String(bad))
  }
  assert.equal(parseCvssV4Score('7.0', 'high').valid, true)
  assert.equal(parseCvssV4Score('7.0', 'medium').valid, false)
  assert.equal(parseCvssV4Score('0.0', 'medium').valid, false)
})

await test('review state separates original judgment, formal grade and disposition', () => {
  const base = { severity: 'high', status: 'verified', sourceKind: 'formal', recordType: 'issue' }
  const a = resolveReviewState({ record: base })
  assert.equal(a.reviewState, 'review'); assert.equal(a.finalSeverity, null)
  const c = resolveReviewState({ record: base, formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: null, ratingSystem: '', basisNote: '事实确认依据' } })
  assert.equal(c.reviewState, 'needs-grade'); assert.equal(c.finalSeverity, null)
  const d = resolveReviewState({ record: base, formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '人工复核依据' } })
  assert.equal(d.reviewState, 'confirmed'); assert.equal(d.finalSeverity, 'medium')
  const e = resolveReviewState({ record: base, formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: 'cvss-v4.0', ratingScore: '8.9', ruleVersion: '4.0', basisNote: '人工复核依据' } })
  assert.equal(e.reviewState, 'confirmed'); assert.equal(e.finalSeverity, 'high')
  const f = resolveReviewState({ record: base, formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: 'custom', current: false } })
  assert.equal(f.reviewState, 'review')
  const g = resolveReviewState({ record: base, formalReview: { decision: 'confirmed', issueConfirmed: false, disposition: 'excluded', basisNote: '排除依据' } })
  assert.equal(g.reviewState, 'excluded'); assert.equal(g.finalSeverity, null)
  const h = resolveReviewState({ record: base, formalReview: { decision: 'confirmed', issueConfirmed: false, disposition: 'fixed', basisNote: '修复依据' } })
  assert.equal(h.reviewState, 'fixed')
  const info = resolveReviewState({ record: { ...base, recordType: 'info', severity: 'info' } })
  assert.equal(info.reviewState, 'info'); assert.equal(info.finalSeverity, null)
  const none = resolveReviewState({ record: base, formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'none', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '人工复核依据' } })
  assert.equal(none.reviewState, 'confirmed'); assert.equal(none.finalSeverity, 'none')
  const cvssMismatch = resolveReviewState({ record: base, formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium', ratingSystem: 'cvss-v4.0', ratingScore: '8.0', ruleVersion: '4.0', basisNote: '人工复核依据' } })
  assert.equal(cvssMismatch.reviewState, 'needs-grade')
  const readFail = resolveReviewState({ record: base, reviewReadError: 'timeout' })
  assert.equal(readFail.reviewState, 'unknown')
  const unverified = { ...base, sourceKind: 'unverified' }
  const j = resolveReviewState({ record: unverified })
  assert.equal(j.reviewState, 'review'); assert.equal(j.reasonCode, 'source-unverified')
  assert.equal(normalizeSourceKind('样例'), 'sample')
  assert.equal(normalizeSourceKind('待核'), 'unverified')
  assert.equal(normalizeSourceKind(''), 'unverified')
  assert.equal(normalizeSourceKind('   '), 'unverified')
  assert.equal(normalizeSourceKind('未知来源值'), 'unverified')
  const noBasis = resolveReviewState({ record: base, formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '' } })
  assert.equal(noBasis.reviewState, 'needs-grade')
  const noRuleVersion = resolveReviewState({ record: base, formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '', basisNote: '依据' } })
  assert.equal(noRuleVersion.reviewState, 'needs-grade')
})

await test('FindingPresentation keys and baseline counts across A-J (T01/T02/T06)', () => {
  const row = (id, overrides = {}) => ({
    sessionId: 's1', findingId: id, roundId: 's1:1', revision: 'v1', updatedAt: '2026-12-22T00:00:00.000Z',
    title: 'original ' + id, severity: 'high', status: 'verified', sourceKind: 'formal', recordType: 'issue',
    ...overrides,
  })
  const presentations = []
  for (const id of ['A', 'B', 'F', 'G']) presentations.push(toFindingPresentation(row(id, {
    formalReview: id === 'F' ? { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '旧依据', current: false }
      : id === 'G' ? { decision: 'confirmed', issueConfirmed: false, disposition: 'excluded', basisNote: '排除依据' } : null,
  }), { nameMeta: id === 'B' ? { entity: '示例学院' } : { entity: '星河学院', system: '教务系统', location: '成绩导出', issueType: '信息泄露漏洞' } }))
  presentations.push(toFindingPresentation(row('C', { formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: null, ratingSystem: '', basisNote: '事实确认' } })))
  presentations.push(toFindingPresentation(row('D', { formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '人工复核依据' } })))
  presentations.push(toFindingPresentation(row('E', { formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '人工复核依据' } })))
  presentations.push(toFindingPresentation(row('H', { severity: 'low', formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'low', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '修复依据', disposition: 'fixed' } })))
  presentations.push(toFindingPresentation(row('I', { sourceKind: 'sample' })))
  presentations.push(toFindingPresentation(row('J', { severity: '', sourceKind: 'unverified' })))
  const rows = presentations.map(p => ({ presentation: p }))
  const summary = findingsSummary(rows, { source: 'formal', recordType: 'issue' })
  assert.equal(summary.total, 8)
  assert.deepEqual(summary.states, { review: 3, 'needs-grade': 1, confirmed: 2, excluded: 1, fixed: 1, unknown: 0, info: 0 })
  assert.equal(summary.grades.medium, 1); assert.equal(summary.grades.high, 1); assert.equal(summary.grades.critical, 0)
  const all = findingsSummary(rows, { source: 'all', recordType: 'issue' })
  assert.equal(all.total, 10)
  assert(presentations.every(p => p.revision === 'v1'))
  const pA = presentations[0]
  assert.deepEqual(JSON.parse(pA.entityKey), ['saker.finding', 's1', 'A'])
  assert.deepEqual(JSON.parse(pA.snapshotKey), ['saker.finding', 's1', 'A', 's1:1', 'v1'])
  assert.equal(pA.titleState, 'unconfirmed')
  assert.equal(presentations.find(p => p.findingId === 'B').titleState, 'incomplete')
  assert.equal(presentations.find(p => p.findingId === 'C').formalCounted, false, 'needs-grade is not confirmed')
  assert.equal(presentations.find(p => p.findingId === 'D').formalCounted, true)
  assert.equal(presentations.filter(p => p.finalSeverity === 'high').length, 1, 'only E is a formal high; raw high A/C/F/G never count')
  assert.equal(presentations.find(p => p.displayTitle.includes('疑似')).titleState, 'unconfirmed')
  assert.equal(toFindingPresentation(row('X', { severity: 'high', title: '高危 信息泄露', sourceKind: 'sample' })).formalCounted, false)
  // Same ID in another session and another version never shares keys.
  const pE = presentations.find(p => p.findingId === 'E')
  const otherSession = toFindingPresentation(row('E', { sessionId: 's2' }))
  const newerVersion = toFindingPresentation(row('E', { revision: 'v2', updatedAt: '2026-12-22T01:00:00.000Z' }))
  assert.notEqual(pE.entityKey, otherSession.entityKey)
  assert.notEqual(pE.snapshotKey, newerVersion.snapshotKey)
})

await test('missing and illegal severity are never stored as medium (T01)', () => {
  const store = openStore(':memory:')
  startTaskPolicy(store, 'sev-root', { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
  const missing = registerFinding(store, 'sev-root', 'pentest', { title: 'missing severity' })
  assert.equal(missing.severity, '')
  const blank = registerFinding(store, 'sev-root', 'pentest', { title: 'blank severity', severity: '' })
  assert.equal(blank.severity, '')
  assert.throws(() => registerFinding(store, 'sev-root', 'pentest', { title: 'invalid', severity: 'urgent' }), /severity/)
  assert.throws(() => updateFinding(store, 'sev-root', 'pentest', missing.id, { severity: 'urgent' }), /severity/)
  assert.equal(getFinding(store, 'sev-root', missing.id).severity, '', 'failed update does not rewrite old value')
  const valid = registerFinding(store, 'sev-root', 'pentest', { title: 'valid', severity: 'medium' })
  assert.equal(valid.severity, 'medium')
  const unchanged = updateFinding(store, 'sev-root', 'pentest', valid.id, { title: 'renamed only' })
  assert.equal(unchanged.severity, 'medium')
})

await test('name metadata is append-only, idempotent and preserves original record', () => {
  const store = openStore(':memory:')
  startTaskPolicy(store, 'name-root', { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
  const f = registerFinding(store, 'name-root', 'pentest', { title: '示例学院', severity: 'high', target: 'https://fixture.example' })
  writeFindingMeta(store, 'name-root', f.id, { sourceKind: 'formal', recordType: 'issue' })
  const before = getFinding(store, 'name-root', f.id)
  const saved = saveFindingName(store, {
    rootId: 'name-root', findingId: f.id, requestId: 'name-request-0001',
    expectedFindingRevision: before.updatedAt, expectedNameRevision: 0,
    name: { entity: '星河学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' },
  })
  assert.equal(saved.ok, true); assert.equal(saved.idempotent, false)
  const replay = saveFindingName(store, {
    rootId: 'name-root', findingId: f.id, requestId: 'name-request-0001',
    expectedFindingRevision: before.updatedAt, expectedNameRevision: 0,
    name: { entity: '星河学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' },
  })
  assert.equal(replay.idempotent, true)
  assert.throws(() => saveFindingName(store, {
    rootId: 'name-root', findingId: f.id, requestId: 'name-request-0001', expectedFindingRevision: before.updatedAt,
    name: { entity: '别的学院', system: '', location: '', issueType: '' },
  }), /请求 ID/)
  assert.throws(() => saveFindingName(store, {
    rootId: 'name-root', findingId: f.id, requestId: 'name-request-0002', expectedNameRevision: 0,
    name: { entity: '星河学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' },
  }), /名称已在另一窗口更新/)
  const after = getFinding(store, 'name-root', f.id)
  assert.equal(after.title, before.title, 'structured name never rewrites original title')
  assert.equal(after.severity, before.severity)
  assert.equal(after.updatedAt, before.updatedAt, 'renaming does not inflate original updated time')
  const meta = readFindingPresentationMeta(store, 'name-root', f.id)
  assert.equal(meta.nameLatest.name.entity, '星河学院')
  const detail = findingPresentationDetail(store, 'name-root', f.id, {
    ...before, sessionId: 'name-root', findingId: f.id, updatedAt: before.updatedAt, title: before.title, severity: before.severity,
  })
  assert.equal(detail.presentation.displayTitle, '星河学院-教务系统-成绩导出功能处疑似存在信息泄露问题')
  assert.equal(detail.presentation.editable, true)
})

await test('formal review is append-only, validates rating, and invalidates on key basis changes but not title (T04)', () => {
  const store = openStore(':memory:')
  startTaskPolicy(store, 'formal-root', { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
  const f = registerFinding(store, 'formal-root', 'pentest', { title: '原始问题', severity: 'high', target: 'https://fixture.example', description: '描述 A' })
  saveFindingName(store, { rootId: 'formal-root', findingId: f.id, requestId: 'formal-name-0001', expectedFindingRevision: f.updatedAt,
    name: { entity: '星河学院', system: '教务系统', location: '导出', issueType: 'SQL注入漏洞' } })
  let current = getFinding(store, 'formal-root', f.id)
  assert.throws(() => saveFindingFormalReview(store, {
    rootId: 'formal-root', findingId: f.id, requestId: 'formal-bad-0001', expectedFindingRevision: current.updatedAt,
    decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium', ratingSystem: 'cvss-v4.0', ratingScore: '7.8',
    ruleVersion: '4.0', basisNote: 'score conflict',
  }), /CVSS|评分|INVALID/)
  assert.throws(() => saveFindingFormalReview(store, {
    rootId: 'formal-root', findingId: f.id, requestId: 'formal-bad-0002', expectedFindingRevision: current.updatedAt,
    decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '   ',
  }), /依据/)
  assert.throws(() => saveFindingFormalReview(store, {
    rootId: 'formal-root', findingId: f.id, requestId: 'formal-bad-0003', expectedFindingRevision: current.updatedAt,
    decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium', ratingSystem: '校规甲', ruleVersion: '', basisNote: '依据',
  }), /版本/)
  const saved = saveFindingFormalReview(store, {
    rootId: 'formal-root', findingId: f.id, requestId: 'formal-good-0001', expectedFindingRevision: current.updatedAt,
    decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium', ratingSystem: 'cvss-v4.0', ratingScore: '5.5',
    ratingVector: 'CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N/VC:L/VI:L/VA:N/SC:N/SI:N/SA:N', ruleVersion: '4.0', basisNote: '人工复核依据',
  })
  assert.equal(saved.ok, true); assert.equal(saved.formalReview.formalSeverity, 'medium')
  const replay = saveFindingFormalReview(store, {
    rootId: 'formal-root', findingId: f.id, requestId: 'formal-good-0001', expectedFindingRevision: current.updatedAt,
    decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium', ratingSystem: 'cvss-v4.0', ratingScore: '5.5',
    ratingVector: 'CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N/VC:L/VI:L/VA:N/SC:N/SI:N/SA:N', ruleVersion: '4.0', basisNote: '人工复核依据',
  })
  assert.equal(replay.idempotent, true)
  const attached = attachFindingPresentations(store, [{
    sessionId: 'formal-root', findingId: f.id, updatedAt: current.updatedAt, revision: current.updatedAt,
    title: current.title, severity: current.severity, description: current.description, impact: current.impact,
    evidence: current.evidence, target: current.target, type: current.type, evidenceRefs: current.evidenceRefs,
    sourceKind: 'formal', recordType: 'issue',
  }])
  assert.equal(attached[0].reviewState, 'confirmed'); assert.equal(attached[0].finalSeverity, 'medium')
  assert.equal(attached[0].displayTitle, '星河学院-教务系统-导出处存在SQL注入漏洞')
  // Title only: formal decision remains current (basis excludes title/updatedAt).
  const renamed = updateFinding(store, 'formal-root', 'pentest', f.id, { title: '改名不改结论' })
  let rows = readFindingPresentationMeta(store, 'formal-root', f.id)
  assert.equal(rows.formalLatest.current, true)
  // Key basis change invalidates current review but keeps history.
  const changed = updateFinding(store, 'formal-root', 'pentest', f.id, { description: '描述 B：关键依据已变更' })
  rows = readFindingPresentationMeta(store, 'formal-root', f.id)
  assert.equal(rows.formalLatest.current, false)
  assert.equal(rows.formalLatest.stale, true)
  assert.equal(readFindingFormalReviews(store, 'formal-root', f.id).length, 1, 'history is retained, not overwritten')
  const afterBasis = attachFindingPresentations(store, [{
    sessionId: 'formal-root', findingId: f.id, updatedAt: changed.updatedAt, revision: changed.updatedAt,
    title: changed.title, severity: changed.severity, description: changed.description, impact: changed.impact,
    evidence: changed.evidence, target: changed.target, type: changed.type, evidenceRefs: changed.evidenceRefs,
    sourceKind: 'formal', recordType: 'issue',
  }])[0]
  assert.equal(afterBasis.reviewState, 'review'); assert.equal(afterBasis.finalSeverity, null)
})

await test('historical round does not borrow later name or review', () => {
  const store = openStore(':memory:')
  startTaskPolicy(store, 'hist-root', { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
  const f = registerFinding(store, 'hist-root', 'pentest', { title: '旧标题', severity: 'high', target: 'https://fixture.example' })
  saveFindingName(store, { rootId: 'hist-root', findingId: f.id, roundId: 'hist-root:1', requestId: 'hist-name-0001',
    expectedFindingRevision: f.updatedAt, name: { entity: '旧单位', system: '旧系统', location: '旧位置', issueType: '旧问题' } })
  const formal = saveFindingFormalReview(store, { rootId: 'hist-root', findingId: f.id, roundId: 'hist-root:1', requestId: 'hist-formal-0001',
    expectedFindingRevision: f.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '旧轮结论' })
  const detailOld = findingPresentationDetail(store, 'hist-root', f.id, {
    sessionId: 'hist-root', findingId: f.id, updatedAt: f.updatedAt, title: f.title, severity: f.severity,
  }, { historical: true, roundId: 'hist-root:1' })
  assert.equal(detailOld.presentation.displayTitle, '旧单位-旧系统-旧位置处存在旧问题漏洞')
  assert.equal(detailOld.presentation.reviewState, 'confirmed')
  const detailOther = findingPresentationDetail(store, 'hist-root', f.id, {
    sessionId: 'hist-root', findingId: f.id, updatedAt: f.updatedAt, title: f.title, severity: f.severity,
  }, { historical: true, roundId: 'hist-root:2' })
  assert.equal(detailOther.presentation.reviewState, 'review', 'later round has no decision')
  assert.equal(detailOther.presentation.displayTitle, '旧标题')
  assert.equal(formal.ok, true)
})

await test('substantive owner change invalidates review and restoring text does not revive it (04-1/04-2)', () => {
  const store = openStore(':memory:')
  startTaskPolicy(store, 'entity-root', { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
  const f = registerFinding(store, 'entity-root', 'pentest', { title: '原始问题', severity: 'high', target: 'https://fixture.example', description: '原依据' })
  saveFindingName(store, { rootId: 'entity-root', findingId: f.id, requestId: 'entity-name-0001',
    expectedFindingRevision: f.updatedAt, name: { entity: '星河学院', system: '教务系统', location: '导出', issueType: '信息泄露漏洞' } })
  saveFindingFormalReview(store, { rootId: 'entity-root', findingId: f.id, requestId: 'entity-review-0001',
    expectedFindingRevision: f.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
    ratingSystem: '校规甲', ruleVersion: '1', basisNote: '原单位人工依据' })
  saveFindingName(store, { rootId: 'entity-root', findingId: f.id, requestId: 'entity-name-0002',
    expectedFindingRevision: f.updatedAt, expectedNameRevision: 1,
    name: { entity: '乙学院', system: '教务系统', location: '导出', issueType: '信息泄露漏洞' } })
  assert.equal(readFindingPresentationMeta(store, 'entity-root', f.id).formalLatest.current, false)
  saveFindingName(store, { rootId: 'entity-root', findingId: f.id, requestId: 'entity-name-0003',
    expectedFindingRevision: f.updatedAt, expectedNameRevision: 2,
    name: { entity: '星河学院', system: '教务系统', location: '导出', issueType: '信息泄露漏洞' } })
  assert.equal(readFindingPresentationMeta(store, 'entity-root', f.id).formalLatest.current, false,
    'restoring the original wording must not auto-revive the old review')
  assert.equal(readFindingFormalReviews(store, 'entity-root', f.id).length, 1)
})

await test('T10 stale writes conflict while independent name and note edits merge; lost response is idempotent', () => {
  const store = openStore(':memory:')
  startTaskPolicy(store, 't10-root', { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
  const f = registerFinding(store, 't10-root', 'pentest', { title: '原题 T10', severity: 'high', target: 'https://fixture.example' })
  const roundId = 't10-root:1'
  const note1 = saveFindingNote(store, { sessionId: 't10-root', roundId, findingId: f.id,
    body: '窗口 B 已改备注', expectedRevision: 0, at: '2026-12-22T10:00:00.000Z' })
  assert.equal(note1.note.revision, 1)
  const name1 = saveFindingName(store, {
    rootId: 't10-root', findingId: f.id, roundId, requestId: 't10-name-000001',
    expectedFindingRevision: f.updatedAt, expectedNameRevision: 0,
    name: { entity: '星河学院', system: '教务系统', location: '成绩导出', issueType: '信息泄露漏洞' },
  })
  assert.equal(name1.ok, true)
  // A note edit uses only note revision and does not overwrite or conflict with name metadata.
  const note2 = saveFindingNote(store, { sessionId: 't10-root', roundId, findingId: f.id,
    body: '窗口 A 已提交的新备注', expectedRevision: 1, at: '2026-12-22T10:01:00.000Z' })
  assert.equal(note2.note.revision, 2)
  assert.equal(readFindingPresentationMeta(store, 't10-root', f.id).nameLatest.name.entity, '星河学院')
  assert.throws(() => saveFindingNote(store, { sessionId: 't10-root', roundId, findingId: f.id,
    body: '窗口 B 晚到的旧备注', expectedRevision: 1, at: '2026-12-22T10:02:00.000Z' }), /备注已在另一个窗口更新|note-conflict/)
  // Stale name revision or stale finding revision is rejected and never overwrites a committed value.
  assert.throws(() => saveFindingName(store, {
    rootId: 't10-root', findingId: f.id, roundId, requestId: 't10-name-000002',
    expectedFindingRevision: f.updatedAt, expectedNameRevision: 0,
    name: { entity: '覆盖学院', system: '教务系统', location: '成绩导出', issueType: '信息泄露漏洞' },
  }), /名称已在另一窗口更新|NAME_CONFLICT/)
  const current = getFinding(store, 't10-root', f.id)
  const changed = updateFinding(store, 't10-root', 'pentest', f.id, { description: '窗口 B 的关键依据已变更' })
  assert.notEqual(changed.updatedAt, current.updatedAt)
  assert.throws(() => saveFindingName(store, {
    rootId: 't10-root', findingId: f.id, roundId, requestId: 't10-name-000003',
    expectedFindingRevision: current.updatedAt, expectedNameRevision: 1,
    name: { entity: '晚到窗口学院', system: '教务系统', location: '成绩导出', issueType: '信息泄露漏洞' },
  }), /另一窗口更新|PRESENTATION_CONFLICT/)
  // Replaying the exact committed request returns idempotent success even when the caller lost the response.
  const replay = saveFindingName(store, {
    rootId: 't10-root', findingId: f.id, roundId, requestId: 't10-name-000001',
    expectedFindingRevision: f.updatedAt, expectedNameRevision: 0,
    name: { entity: '星河学院', system: '教务系统', location: '成绩导出', issueType: '信息泄露漏洞' },
  })
  assert.equal(replay.idempotent, true)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_names WHERE session_id=? AND finding_id=?').get('t10-root', f.id).n, 1)
  assert.equal(store.db.prepare('SELECT body FROM saker_finding_notes WHERE session_id=? AND finding_id=?').get('t10-root', f.id).body, '窗口 A 已提交的新备注')
})

console.log(failed ? `\n${failed} finding presentation checks failed` : '\nfinding presentation checks passed')
process.exitCode = failed ? 1 : 0
