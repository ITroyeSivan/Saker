import './test-home-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { openStore, registerFinding, updateFinding, getFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy, archiveTaskRound, updateTaskProgress } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js'
import { saveChecks, readChecks } from '../plugins/dsh-redteam-results/lib/checked.js'
import { importPastedMaterial } from '../plugins/dsh-redteam-results/lib/materials-import.js'
import { saveFindingEvidenceReview, readFindingEvidenceReviews } from '../plugins/dsh-redteam-results/lib/finding-evidence-reviews.js'
import { findingDeliveryState, outcomeSummary, deliveryMaterialDigest } from '../plugins/dsh-redteam-results/lib/delivery.js'
import { DELIVERY_SNAPSHOT_VERSIONS, truncateUtf8Preview } from '../plugins/dsh-redteam-results/lib/bundle.js'
import { workbenchQuery } from '../plugins/dsh-redteam-results/lib/workbench.js'
import { createProjectRun, transitionProjectRun, defineProjectChecks, recordProjectCheck,
  upsertProjectSource, beginProjectAction, finishProjectAction, readProjectRun } from '../plugins/dsh-redteam-results/lib/project-store.js'
import { buildProjectDeliveryFiles } from '../plugins/dsh-redteam-results/lib/project-delivery.js'
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js'

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-delivery-gaps-'))
process.env.DSH_HOME = home
process.env.DSH_ATLAS_DB = path.join(home, 'unused-atlas.db')

try {
  await test('C09 legacy checked rows migrate once with explicit 1/2/1 attribution and fault rollback', () => {
    const dbPath = path.join(home, 'migration.db')
    let store = openStore(dbPath)
    startTaskPolicy(store, 'legacy-migrate', { mode: 'regular', question: 'legacy migration', budget: { workers: 0 } }, 1000)
    const record = { assetId: 'a', entryId: 'legacy', endpoint: 'https://example.invalid/a',
      methodVersion: 'v1', authContext: 'fixture', requestRevision: 'r1',
      asset: 'example.invalid', check: 'legacy check', status: 'not-tested', executed: false, evidenceIds: [] }
    const insertLegacy = store.db.prepare('INSERT INTO checked_items(session_id,context_key,record,updated_at) VALUES(?,?,?,?)')
    insertLegacy.run('legacy-migrate', 'confirmed', JSON.stringify({ ...record, roundId: 'legacy-migrate:1000' }), '2026-01-01T00:00:00.000Z')
    insertLegacy.run('legacy-migrate', 'time-only', JSON.stringify(record), '2026-01-01T00:00:00.000Z')
    insertLegacy.run('legacy-migrate', 'conflict', JSON.stringify({ ...record, roundId: 'other:1000' }), '2026-01-01T00:00:00.000Z')
    insertLegacy.run('legacy-migrate', 'corrupt', '{not-json', '2026-01-01T00:00:00.000Z')
    store.db.exec('DELETE FROM checked_legacy_migrations')
    store.db.exec('PRAGMA user_version = 13')
    store.close()

    store = openStore(dbPath)
    try {
      const rows = readChecks(store, 'legacy-migrate')
      assert.equal(rows.filter(row => row.attribution === 'legacy-explicit-round').length, 1)
      assert.equal(rows.filter(row => row.attribution === 'legacy-unattributed').length, 2)
      assert.equal(rows.filter(row => row.attribution === 'legacy-corrupt').length, 1)
      const audit = JSON.parse(store.db.prepare("SELECT details FROM saker_schema_migrations WHERE migration_id='checked_round_items_v1'").get().details)
      assert.deepEqual({ confirmed: audit.confirmed, unattributed: audit.unattributed, isolated: audit.isolated },
        { confirmed: 1, unattributed: 2, isolated: 1 })
      const before = rows.map(row => [row.contextKey, row.attribution, row.roundId, row.revision]).sort()
      store.close()
      store = openStore(dbPath)
      const after = readChecks(store, 'legacy-migrate').map(row => [row.contextKey, row.attribution, row.roundId, row.revision]).sort()
      assert.deepEqual(after, before, 'second open must not duplicate or reclassify rows')
    } finally { store.close() }

    const faultPath = path.join(home, 'migration-fault.db')
    let fault = openStore(faultPath)
    startTaskPolicy(fault, 'legacy-fault', { mode: 'regular', budget: { workers: 0 } }, 2000)
    fault.db.prepare('INSERT INTO checked_items(session_id,context_key,record,updated_at) VALUES(?,?,?,?)')
      .run('legacy-fault', 'fault-key', JSON.stringify({ ...record, roundId: 'legacy-fault:2000' }), '2026-01-01T00:00:00.000Z')
    fault.db.exec('DELETE FROM checked_legacy_migrations')
    fault.db.exec('PRAGMA user_version = 13')
    fault.db.exec(`CREATE TRIGGER injected_checked_migration_failure BEFORE INSERT ON checked_round_items
      WHEN NEW.context_key='fault-key' BEGIN SELECT RAISE(ABORT,'injected failure'); END`)
    fault.close()
    assert.throws(() => openStore(faultPath), /injected failure/)
    const raw = new DatabaseSync(faultPath)
    try {
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM checked_legacy_migrations').get().n, 0)
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM checked_round_items').get().n, 0)
      assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 13)
      raw.exec('DROP TRIGGER injected_checked_migration_failure')
    } finally { raw.close() }
    fault = openStore(faultPath)
    try {
      assert.equal(readChecks(fault, 'legacy-fault').filter(row => row.attribution === 'legacy-explicit-round').length, 1)
    } finally { fault.close() }
  })

  await test('C11 preview snapshot changes for evidence quality, manual review, stale review and ordinary report', async () => {
    const store = openStore(':memory:')
    try {
      const sid = 'snapshot'
      startTaskPolicy(store, sid, { mode: 'regular', target: 'https://snapshot.invalid', budget: { workers: 0 } }, 3000)
      const material = importPastedMaterial(store, sid, { text: 'snapshot evidence', name: 'evidence.txt' }, { home })
      const finding = registerFinding(store, sid, 'pentest', {
        title: 'snapshot finding', target: 'https://snapshot.invalid', evidenceRefs: [{ kind: 'file', id: material.id }],
      })
      const roundId = sid + ':3000'
      const preview = async () => dispatch({}, store, 'delivery.bundle', { sessionId: sid, roundId, preview: true })
      const p1 = await preview()
      assert.equal(p1.ok, true, p1.error)
      assert.equal(typeof p1.snapshot, 'string')

      const current = getFinding(store, sid, finding.id)
      const currentReview = readFindingEvidenceReviews(store, sid, current)
      const head = store.db.prepare('SELECT COALESCE(MAX(review_seq),0) AS seq FROM finding_evidence_reviews WHERE session_id=? AND finding_id=?')
        .get(sid, finding.id).seq
      saveFindingEvidenceReview(store, sid, {
        findingId: finding.id, requestId: 'snapshot-review-1', decision: 'supported',
        note: '合成材料足以支持当前判断', refs: [{ kind: 'file', id: material.id }],
        expectedFindingRevision: currentReview.findingRevision, expectedBasisDigest: currentReview.basisDigest,
        expectedHeadSeq: head,
      })
      const p2 = await preview()
      assert.notEqual(p2.snapshot, p1.snapshot)
      await assert.rejects(dispatch({}, store, 'delivery.bundle',
        { sessionId: sid, roundId, expectedSnapshot: p1.snapshot }), /内容已变化/)

      store.db.prepare('DELETE FROM business_materials WHERE session_id=? AND id=?').run(sid, material.id)
      const p3 = await preview()
      assert.notEqual(p3.snapshot, p2.snapshot)
      const afterChange = getFinding(store, sid, finding.id)
      assert.equal(afterChange.userEvidenceReview.headState, 'stale')
      await assert.rejects(dispatch({}, store, 'delivery.bundle',
        { sessionId: sid, roundId, expectedSnapshot: p2.snapshot }), /内容已变化/)

      store.db.prepare('INSERT INTO task_cost_events(session_id,seq,at,kind,record) VALUES(?,?,?,?,?)')
        .run(sid, 901, 4000, 'assistant/message', JSON.stringify({
          text: '普通结果报告：合成材料已复核。', preview: '普通结果报告：合成材料已复核。',
          callState: 'returned', truncated: false,
        }))
      const p4 = await preview()
      assert.notEqual(p4.snapshot, p3.snapshot)
      await assert.rejects(dispatch({}, store, 'delivery.bundle',
        { sessionId: sid, roundId, expectedSnapshot: p3.snapshot }), /内容已变化/)
    } finally { store.close() }
  })

  await test('C13 unrelated round changes do not invalidate A and revoked read permission clears the old preview', async () => {
    const store = openStore(':memory:')
    try {
      startTaskPolicy(store, 'scope-a', { mode: 'regular', target: 'https://a.invalid', budget: { workers: 0 } }, 5000)
      startTaskPolicy(store, 'scope-b', { mode: 'regular', target: 'https://b.invalid', budget: { workers: 0 } }, 6000)
      const base = { assetId: 'a', entryId: 'check', endpoint: 'https://a.invalid/x', methodVersion: 'v1',
        authContext: 'fixture', requestRevision: 'r1', asset: 'a.invalid', check: 'check',
        status: 'not-tested', executed: false, evidenceIds: [] }
      saveChecks(store, 'scope-a', [base], { roundId: 'scope-a:5000' })
      let allowed = true
      const ctxA = { authorizeDelivery: id => id === 'scope-a' && allowed }
      const preview = await dispatch(ctxA, store, 'delivery.bundle', {
        sessionId: 'scope-a', roundId: 'scope-a:5000', preview: true,
      })
      saveChecks(store, 'scope-b', [{ ...base, entryId: 'b-check', endpoint: 'https://b.invalid/x' }], { roundId: 'scope-b:6000' })
      const downloaded = await dispatch(ctxA, store, 'delivery.bundle', {
        sessionId: 'scope-a', roundId: 'scope-a:5000', expectedSnapshot: preview.snapshot,
      })
      assert.equal(downloaded.ok, true)
      allowed = false
      await assert.rejects(dispatch(ctxA, store, 'delivery.bundle', {
        sessionId: 'scope-a', roundId: 'scope-a:5000', expectedSnapshot: preview.snapshot,
      }), /权限|不可读取|scope/i)
    } finally { store.close() }
  })

  await test('C15 empty round, long Chinese preview and failed read stay distinguishable', async () => {
    const store = openStore(':memory:')
    try {
      startTaskPolicy(store, 'empty-round', { mode: 'regular', budget: { workers: 0 } }, 7000)
      const empty = await dispatch({}, store, 'delivery.bundle', {
        sessionId: 'empty-round', roundId: 'empty-round:7000', preview: true,
      })
      assert.equal(empty.checkedCount, 0)
      assert.equal(empty.previewTruncated, false)
      // The UI truncation indicator is exercised by the handoff panel state test;
      // the backend keeps the complete files and only bounds the preview text.
      store.close()
      await assert.rejects(async () => dispatch({}, store, 'delivery.bundle', {
        sessionId: 'empty-round', roundId: 'empty-round:7000', preview: true,
      }))
    } finally { try { store.close() } catch {} }
  })

  await test('C23 duplicate delivery groups stay one, and a negative/history review removes only the valid group', () => {
    const method = endpoint => ({ kind: 'method', mechanism: 'same-mechanism', methodVersion: 'v1', endpoint,
      prerequisites: [], dependencies: [], parameters: [], steps: ['Open endpoint', 'Compare response'],
      successCriterion: 'Observed controlled difference', reviewSteps: 'Repeat with control',
      verification: { status: 'verified', evidenceIds: ['request'] }, judgment: { source: 'host', basis: 'host receipt' } })
    const ready = (id, review) => {
      const endpoint = 'https://group.invalid/api'
      const finding = {
        id, sessionId: 'group', mode: 'pentest', title: 'group ' + id, severity: 'high',
        status: 'verified', evidenceLevel: 'impact', impact: 'controlled impact', evidence: 'host receipt',
        proofKind: 'execution', secondRating: 'high', secondRatingNote: 'independent replay',
        reproduction: JSON.stringify(method(endpoint)),
        requestPkt: 'POST /api HTTP/1.1\r\nHost: group.invalid\r\n\r\nprobe',
        responsePkt: 'HTTP/1.1 200 OK\r\n\r\nmarker',
        evidenceRefs: [], userEvidenceReview: review,
      }
      finding.executionEvidence = { verified: true, impactVerified: true, binding: deliveryMaterialDigest(finding) }
      finding.evidenceReferenceValidation = { missing: [], reproductionMissing: [] }
      finding.judgmentValidation = { host: true, user: false }
      return finding
    }
    const supported = { decision: 'supported', headState: 'current', reviewTotal: 1 }
    const insufficient = { decision: 'insufficient', headState: 'current', reviewTotal: 1 }
    const first = ready('f1', supported), second = ready('f2', supported)
    assert.equal(findingDeliveryState(first).ready, true)
    let summary = outcomeSummary([first, second])
    assert.equal(summary.confirmedFindings, 1)
    assert.deepEqual(summary.outcomes[0].sources.map(row => row.findingId), ['f1', 'f2'])
    summary = outcomeSummary([first, { ...second, userEvidenceReview: insufficient }])
    assert.equal(summary.confirmedFindings, 1)
    summary = outcomeSummary([{ ...first, userEvidenceReview: insufficient }, { ...second, userEvidenceReview: insufficient }])
    assert.equal(summary.confirmedFindings, 0)
    assert.equal(summary.incompleteRecords, 2)
  })

  await test('C24 material version change keeps old review history and requires a new current review', async () => {
    const store = openStore(':memory:')
    try {
      const sid = 'review-version'
      startTaskPolicy(store, sid, { mode: 'regular', budget: { workers: 0 } }, 9000)
      const v1 = importPastedMaterial(store, sid, { text: 'version one', name: 'v1.txt' }, { home })
      const finding = registerFinding(store, sid, 'pentest', {
        title: 'versioned evidence', target: 'https://version.invalid', evidenceRefs: [{ kind: 'file', id: v1.id }],
      })
      const initial = getFinding(store, sid, finding.id)
      const initialReview = readFindingEvidenceReviews(store, sid, initial)
      saveFindingEvidenceReview(store, sid, {
        findingId: finding.id, requestId: 'version-review-1', decision: 'supported',
        note: 'v1 可核', refs: [{ kind: 'file', id: v1.id }],
        expectedFindingRevision: initialReview.findingRevision, expectedBasisDigest: initialReview.basisDigest,
        expectedHeadSeq: 0,
      })
      const v2 = importPastedMaterial(store, sid, { text: 'version two', name: 'v2.txt' }, { home })
      const roundId = sid + ':9000'
      const preview = () => dispatch({}, store, 'delivery.bundle', { sessionId: sid, roundId, preview: true })
      const beforeVersion = await preview()
      updateFinding(store, sid, 'pentest', finding.id, { evidenceRefs: [{ kind: 'file', id: v2.id }] })
      const stale = readFindingEvidenceReviews(store, sid, getFinding(store, sid, finding.id))
      assert.equal(stale.headState, 'stale')
      assert.equal(stale.reviewTotal, 1)
      const afterVersion = await preview()
      assert.notEqual(afterVersion.snapshot, beforeVersion.snapshot)
      await assert.rejects(dispatch({}, store, 'delivery.bundle', {
        sessionId: sid, roundId, expectedSnapshot: beforeVersion.snapshot,
      }), /内容已变化/)
      const current = getFinding(store, sid, finding.id)
      const currentReview = readFindingEvidenceReviews(store, sid, current)
      saveFindingEvidenceReview(store, sid, {
        findingId: finding.id, requestId: 'version-review-2', decision: 'supported',
        note: 'v2 重新核对', refs: [{ kind: 'file', id: v2.id }],
        expectedFindingRevision: currentReview.findingRevision, expectedBasisDigest: currentReview.basisDigest,
        expectedHeadSeq: 1,
      })
      const history = readFindingEvidenceReviews(store, sid, getFinding(store, sid, finding.id))
      assert.equal(history.headState, 'current')
      assert.equal(history.reviewTotal, 2)
      assert.equal(history.reviewHistory[0].decision, 'supported')
      assert.equal(history.reviewHistory[0].current, true)
      assert.equal(history.reviewHistory[1].current, false)
      const afterReview = await preview()
      assert.notEqual(afterReview.snapshot, afterVersion.snapshot)
      await assert.rejects(dispatch({}, store, 'delivery.bundle', {
        sessionId: sid, roundId, expectedSnapshot: afterVersion.snapshot,
      }), /内容已变化/)
    } finally { store.close() }
  })

  await test('C25 four current round pages 33/44/37/3, 38 unattributed, 0 archived, 155 total', () => {
    const store = openStore(':memory:')
    try {
      const counts = [33, 44, 37, 3]
      const roots = []
      counts.forEach((count, index) => {
        const rootId = 'http-page-' + index
        const startedAt = 1_800_000_000_000 + index * 100000
        roots.push({ rootId, startedAt, count })
        startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://http-page.invalid', budget: { workers: 0 } }, startedAt)
        const insert = store.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)')
        for (let n = 0; n < count; n += 1) {
          insert.run(rootId, 'receipt-' + index + '-' + n, JSON.stringify({
            request: 'GET https://http-page.invalid/' + index + '/' + n + ' HTTP/1.1',
            status: 200, completedAt: new Date(startedAt + 1000 + n).toISOString(),
            outcome: 'response', integrityValid: true,
          }))
        }
      })
      const insertUnattributed = store.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)')
      for (let n = 0; n < 38; n += 1) insertUnattributed.run('unattributed-http', 'unattributed-' + n, JSON.stringify({
        request: 'GET https://unattributed.invalid/' + n + ' HTTP/1.1', status: 404,
        completedAt: new Date(2_000_000_000_000 + n).toISOString(), outcome: 'response', integrityValid: true,
      }))
      const current = workbenchQuery({}, store, { kind: 'traffic.list', context: { scope: 'current' }, page: { limit: 50 } })
      assert.equal(current.page.total, 117)
      const currentIds = []
      let cursor = ''
      for (;;) {
        const page = workbenchQuery({}, store, { kind: 'traffic.list', context: { scope: 'current' }, page: { limit: 50, cursor } })
        currentIds.push(...page.data.map(row => row.id))
        cursor = page.page.nextCursor
        if (!cursor) break
      }
      assert.equal(currentIds.length, 117)
      assert.equal(new Set(currentIds).size, 117)
      for (const root of roots) {
        const page = workbenchQuery({}, store, { kind: 'traffic.list',
          context: { rootId: root.rootId, roundId: root.rootId + ':' + root.startedAt }, page: { limit: 50 } })
        assert.equal(page.page.total, root.count)
      }
      const archived = workbenchQuery({}, store, { kind: 'traffic.list', context: { scope: 'archived' }, page: { limit: 20 } })
      assert.equal(archived.page.total, 0)
      const all = workbenchQuery({}, store, { kind: 'traffic.list', context: { scope: 'all' }, page: { limit: 100 } })
      assert.equal(all.page.total, 155)
      const unattributed = all.data.filter(row => !row.roundId)
      assert.equal(unattributed.length, 38)
      const separate = workbenchQuery({}, store, { kind: 'traffic.list', context: { scope: 'unattributed' }, page: { limit: 50 } })
      assert.equal(separate.page.total, 38)
      assert(separate.data.every(row => !row.roundId))
      assert.equal(new Set([...currentIds, ...all.data.filter(row => row.roundId).map(row => row.id)]).size, 117)
    } finally { store.close() }
  })

  await test('C16/C17/C19/C21 project delivery redacts nested variants, blocks required attachments and isolates runs', () => {
    const store = openStore(':memory:')
    try {
      const sid = 'project-gaps'
      startTaskPolicy(store, sid, { scenario: 'project', question: 'project gaps', budget: { minutes: 10 } })
      const run1 = createProjectRun(store, sid, { question: 'run one' })
      transitionProjectRun(store, sid, run1.runId, 'running', run1.controlRev)
      const [check1] = defineProjectChecks(store, sid, run1.runId, [{
        checkId: 'check-secret', requirement: 'Authorization: Bearer SYNTH_AUTH',
        sourceLocation: 'token=SYNTH_CHECK',
      }])
      recordProjectCheck(store, sid, run1.runId, check1.checkId, {
        executionState: 'ended', verdict: 'needs_check',
        checkedContent: 'Cookie: sid=SYNTH_COOKIE\npassword%3DSYNTH_ENCODED\n[{"api_key":"SYNTH_NESTED"}]\nCONTROL_VISIBLE',
        gaps: 'password=SYNTH_GAP',
      })
      upsertProjectSource(store, sid, {
        sourceId: 'source-secret', sourceRevision: 'rev-1',
        displayName: 'password=SYNTH_NAME.xlsx', kind: 'xlsx', parseState: 'ready',
        sections: [{ sectionId: 's1', text: 'token=SYNTH_SOURCE CONTROL_VISIBLE' }],
      })
      const run1Read = store.db.prepare('SELECT record FROM project_runs WHERE session_id=? AND run_id=?').get(sid, run1.runId)
      const runRecord = JSON.parse(run1Read.record)
      runRecord.sourceSnapshot = [{ sourceId: 'source-secret', sourceRevision: 'rev-1', displayName: 'password=SYNTH_NAME.xlsx' }]
      store.db.prepare('UPDATE project_runs SET record=? WHERE session_id=? AND run_id=?').run(JSON.stringify(runRecord), sid, run1.runId)
      transitionProjectRun(store, sid, run1.runId, 'completed', readProjectRun(store, sid, run1.runId).controlRev)
      const run2 = createProjectRun(store, sid, { question: 'run two' })
      if (run2.state !== 'running') transitionProjectRun(store, sid, run2.runId, 'running', run2.controlRev)
      const [check2] = defineProjectChecks(store, sid, run2.runId, [{ checkId: 'check-two', requirement: 'run two only' }])
      recordProjectCheck(store, sid, run2.runId, check2.checkId, {
        executionState: 'ended', verdict: 'needs_check', checkedContent: 'run two content', gaps: 'run two only',
      })
      const bundle1 = buildProjectDeliveryFiles(store, sid, run1.runId)
      const combined = Object.values(bundle1.files).join('\n')
      for (const secret of ['SYNTH_AUTH', 'SYNTH_CHECK', 'SYNTH_COOKIE', 'SYNTH_ENCODED', 'SYNTH_NESTED', 'SYNTH_GAP', 'SYNTH_SOURCE']) {
        assert(!combined.includes(secret), secret + ' leaked')
      }
      assert(combined.includes('CONTROL_VISIBLE'))
      assert(!bundle1.files['delivery/project-report.md'].includes('run two only'))
      const bundle2 = buildProjectDeliveryFiles(store, sid, run2.runId)
      assert(bundle2.files['delivery/project-report.md'].includes('run two only'))
      assert(!bundle2.files['delivery/project-report.md'].includes('SYNTH_AUTH'))

      const optional = beginProjectAction(store, sid, run2.runId, check2.checkId, {
        attachmentRef: 'missing-optional', attachmentRequired: false,
      })
      finishProjectAction(store, sid, run2.runId, optional.action.actionId, {
        executionState: 'completed', attachmentRef: 'missing-optional',
      })
      const optionalBundle = buildProjectDeliveryFiles(store, sid, run2.runId)
      assert.equal(optionalBundle.missing.some(item => item.kind === 'attachment' && item.excluded === true), true)

      const attachmentBytes = Buffer.from('synthetic attachment')
      const attachmentDigest = createHash('sha256').update(attachmentBytes).digest('hex')
      store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
        .run(sid, 'attachment-sensitive', '', attachmentDigest, JSON.stringify({
          id: 'attachment-sensitive', displayName: '../secret token=SYNTH_ATTACHMENT',
          originalBase64: attachmentBytes.toString('base64'), bytes: attachmentBytes.length,
          digest: attachmentDigest, file: '',
        }))
      const attached = beginProjectAction(store, sid, run2.runId, check2.checkId, {
        attachmentRef: 'attachment-sensitive', attachmentRequired: false,
      })
      finishProjectAction(store, sid, run2.runId, attached.action.actionId, {
        executionState: 'completed', attachmentRef: 'attachment-sensitive',
      })
      const attachedBundle = buildProjectDeliveryFiles(store, sid, run2.runId)
      const attachmentFiles = Object.keys(attachedBundle.files).filter(file => file.includes('/attachments/'))
      assert.equal(attachmentFiles.length, 1)
      assert(!attachmentFiles[0].split('/').includes('..'))
      assert(!JSON.stringify(attachedBundle.files[attachmentFiles[0]]).includes('SYNTH_ATTACHMENT'))
      assert.equal(createHash('sha256').update(attachmentBytes).digest('hex'),
        JSON.parse(store.db.prepare('SELECT record FROM business_materials WHERE session_id=? AND id=?')
          .get(sid, 'attachment-sensitive').record).digest)

      const required = beginProjectAction(store, sid, run2.runId, check2.checkId, {
        attachmentRef: 'missing-required', attachmentRequired: true,
      })
      finishProjectAction(store, sid, run2.runId, required.action.actionId, {
        executionState: 'completed', attachmentRef: 'missing-required',
      })
      assert.throws(() => buildProjectDeliveryFiles(store, sid, run2.runId), /必要附件无法核验/)
    } finally { store.close() }
  })

  await test('C12/C15 snapshot versions and UTF-8 preview boundaries are explicit', async () => {
    const store = openStore(':memory:')
    try {
      startTaskPolicy(store, 'versioned-preview', { mode: 'regular', budget: { workers: 0 } }, 12000)
      const roundId = 'versioned-preview:12000'
      const preview = () => dispatch({}, store, 'delivery.bundle', { sessionId: 'versioned-preview', roundId, preview: true })
      const before = await preview()
      const old = { ...DELIVERY_SNAPSHOT_VERSIONS }
      try {
        DELIVERY_SNAPSHOT_VERSIONS.template = old.template + '-changed'
        const changedTemplate = await preview()
        assert.notEqual(changedTemplate.snapshot, before.snapshot)
        DELIVERY_SNAPSHOT_VERSIONS.template = old.template
        DELIVERY_SNAPSHOT_VERSIONS.privacy = old.privacy + '-changed'
        const changedPrivacy = await preview()
        assert.notEqual(changedPrivacy.snapshot, before.snapshot)
      } finally {
        Object.assign(DELIVERY_SNAPSHOT_VERSIONS, old)
      }
      const sample = '中😀'.repeat(30000)
      for (const limit of [119999, 120000, 120001]) {
        const cut = truncateUtf8Preview(sample, limit)
        assert.equal(cut.truncated, cut.totalBytes > limit)
        assert(cut.bytes <= limit)
        assert(!cut.text.includes('\ufffd'))
        assert.equal(Buffer.byteLength(cut.text, 'utf8'), cut.bytes)
        assert.equal(truncateUtf8Preview(sample, limit).text, cut.text)
        assert.equal(cut.limit, limit)
      }
    } finally { store.close() }
  })

  await test('whole-session report read reaches all 52 events without truncation', async () => {
    const store = openStore(':memory:')
    try {
      const sid = 'whole-52'
      startTaskPolicy(store, sid, { mode: 'regular', budget: { workers: 0 } }, 20000)
      const insert = store.db.prepare('INSERT INTO task_cost_events(session_id,seq,at,kind,record) VALUES(?,?,?,?,?)')
      for (let index = 0; index < 52; index += 1) insert.run(sid, index + 1, 21000 + index,
        'assistant/message', JSON.stringify({ text: 'CONTROL_' + index, callState: 'returned', messageId: 'm' + index }))
      const preview = await dispatch({}, store, 'delivery.bundle', { sessionId: sid, preview: true })
      assert.equal(preview.ordinaryReports, 52)
      assert.equal(preview.files.includes('delivery/reports/index.md'), true)
    } finally { store.close() }
  })

  await test('C11 four snapshot dependencies change independently', async () => {
    const store = openStore(':memory:')
    const makeFinding = (sid, at) => {
      startTaskPolicy(store, sid, { mode: 'regular', budget: { workers: 0 } }, at)
      const material = importPastedMaterial(store, sid, { text: sid + ' evidence', name: sid + '.txt' }, { home })
      const finding = registerFinding(store, sid, 'pentest', {
        title: sid, target: 'https://example.invalid', evidenceRefs: [{ kind: 'file', id: material.id }],
      })
      return { material, finding, roundId: sid + ':' + at }
    }
    const preview = (sid, roundId) => dispatch({}, store, 'delivery.bundle', { sessionId: sid, roundId, preview: true })
    try {
      const quality = makeFinding('c11-quality', 13000)
      const qualityBefore = await preview('c11-quality', quality.roundId)
      store.db.prepare('DELETE FROM business_materials WHERE session_id=? AND id=?').run('c11-quality', quality.material.id)
      assert.notEqual((await preview('c11-quality', quality.roundId)).snapshot, qualityBefore.snapshot)

      const review = makeFinding('c11-review', 14000)
      const reviewBefore = await preview('c11-review', review.roundId)
      const reviewFinding = getFinding(store, 'c11-review', review.finding.id)
      const reviewState = readFindingEvidenceReviews(store, 'c11-review', reviewFinding)
      saveFindingEvidenceReview(store, 'c11-review', {
        findingId: review.finding.id, requestId: 'c11-review-1', decision: 'supported',
        note: '单变量复核变化', refs: [{ kind: 'file', id: review.material.id }],
        expectedFindingRevision: reviewState.findingRevision, expectedBasisDigest: reviewState.basisDigest,
        expectedHeadSeq: 0,
      })
      assert.notEqual((await preview('c11-review', review.roundId)).snapshot, reviewBefore.snapshot)

      const stale = makeFinding('c11-stale', 15000)
      const staleFinding = getFinding(store, 'c11-stale', stale.finding.id)
      const staleState = readFindingEvidenceReviews(store, 'c11-stale', staleFinding)
      saveFindingEvidenceReview(store, 'c11-stale', {
        findingId: stale.finding.id, requestId: 'c11-stale-1', decision: 'supported',
        note: '随后使原件版本变化', refs: [{ kind: 'file', id: stale.material.id }],
        expectedFindingRevision: staleState.findingRevision, expectedBasisDigest: staleState.basisDigest,
        expectedHeadSeq: 0,
      })
      const staleBefore = await preview('c11-stale', stale.roundId)
      store.db.prepare('DELETE FROM business_materials WHERE session_id=? AND id=?').run('c11-stale', stale.material.id)
      assert.notEqual((await preview('c11-stale', stale.roundId)).snapshot, staleBefore.snapshot)

      const report = makeFinding('c11-report', 16000)
      const reportBefore = await preview('c11-report', report.roundId)
      store.db.prepare('INSERT INTO task_cost_events(session_id,seq,at,kind,record) VALUES(?,?,?,?,?)')
        .run('c11-report', 1, 16500, 'assistant/message', JSON.stringify({
          text: '单变量普通报告', callState: 'returned', messageId: 'c11-report-1',
        }))
      assert.notEqual((await preview('c11-report', report.roundId)).snapshot, reportBefore.snapshot)
    } finally { store.close() }
  })

  await test('C07 cleared round is rejected without falling back to the session', async () => {
    const store = openStore(':memory:')
    try {
      const sid = 'c07-clear'
      startTaskPolicy(store, sid, { mode: 'regular', budget: { workers: 0 } }, 17000)
      const base = { assetId: 'a', entryId: 'c07', endpoint: 'https://example.invalid/',
        methodVersion: 'v1', authContext: 'fixture', requestRevision: 'r1',
        asset: 'example.invalid', check: 'c07', status: 'not-tested', executed: false, evidenceIds: [] }
      saveChecks(store, sid, [base], { roundId: sid + ':17000' })
      store.db.prepare('INSERT INTO task_rounds(session_id,started_at,record) VALUES(?,?,?)')
        .run(sid, 17000, JSON.stringify({ startedAt: 17000, endedAt: 18000 }))
      const policy = JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(sid).record)
      store.db.prepare('UPDATE task_policy SET record=? WHERE session_id=?')
        .run(JSON.stringify({ ...policy, startedAt: 18000 }), sid)
      const archived = await dispatch({}, store, 'delivery.bundle', { sessionId: sid, roundId: sid + ':17000', preview: true })
      assert.equal(archived.checkedCount, 1)
      store.db.prepare('DELETE FROM task_rounds WHERE session_id=? AND started_at=?').run(sid, 17000)
      await assert.rejects(dispatch({}, store, 'delivery.bundle', { sessionId: sid, roundId: sid + ':17000', preview: true }),
        /该轮无可用报告|不存在|unknown/)
      const current = await dispatch({}, store, 'delivery.bundle', { sessionId: sid, roundId: sid + ':18000', preview: true })
      assert.equal(current.ok, true)
      assert.equal(current.checkedCount, 0)
    } finally { store.close() }
  })
  await test('delivery.bundle tolerates a host context proxy without authorizeDelivery injection', async () => {
    const store = openStore(':memory:')
    try {
      startTaskPolicy(store, 'proxy-context', { mode: 'regular', budget: { workers: 0 } }, 11000)
      const proxy = new Proxy({}, {
        get(_target, property) {
          if (property === 'get') return () => undefined
          throw new Error('cannot get property "' + String(property) + '" without inject')
        },
      })
      const preview = await dispatch(proxy, store, 'delivery.bundle', {
        sessionId: 'proxy-context', roundId: 'proxy-context:11000', preview: true,
      })
      assert.equal(preview.ok, true, preview.error)
      assert.equal(typeof preview.snapshot, 'string')
    } finally {
      store.close()
    }
  })

} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

console.log(failed ? failed + ' failed' : 'all delivery repair gap tests passed')
process.exitCode = failed ? 1 : 0
