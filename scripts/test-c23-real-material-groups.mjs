import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { openStore, registerFinding, updateFinding, getFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js'
import { executeRecordedRequest, readExecutionReceipt } from '../plugins/dsh-redteam-results/lib/execution-receipts.js'
import { stageMethodClassification } from '../plugins/dsh-redteam-results/lib/method-classification.js'
import { recordImpactReview } from '../plugins/dsh-redteam-results/lib/impact-reviews.js'
import { saveFindingEvidenceReview, readFindingEvidenceReviews } from '../plugins/dsh-redteam-results/lib/finding-evidence-reviews.js'
import { outcomeSummary } from '../plugins/dsh-redteam-results/lib/delivery.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-c23-'))
process.env.DSH_HOME = home
const store = openStore(path.join(home, 'redteam-results', 'results.db'))
const server = http.createServer((req, res) => {
  const mode = new URL(req.url, 'http://fixture.test').searchParams.get('mode')
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end(mode === 'other' ? 'controlled other fixture document' : mode === 'other2' ? 'second controlled document' : 'controlled own fixture document')
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/object'
const host = new URL(endpoint).host
const packet = query => 'GET /api/object' + query + ' HTTP/1.1\r\nHost: ' + host + '\r\nAuthorization: fixture-only\r\n\r\n'
const method = { id: 'fixture-method', version: 'v1', reviewed: true, definition: 'Controlled fixture comparison only' }
const normal = (id, query) => ({ id, revision: 'v1', endpoint, authContext: 'fixture-user', kind: 'api', valid: true,
  request: packet(query), response: 'HTTP/1.1 200 OK\r\n\r\nsubmitted', inputs: [{ name: 'mode', location: 'query', evidenceIds: [id] }] })
const probe = (id, mode) => ({ ...normal(id, '?mode=' + mode), valid: false })
const sid = 'c23-real'

function reproduction(control, probeReceipt) {
  return { kind: 'method', methodId: method.id, methodVersion: method.version, mechanism: 'controlled-fixture-read',
    endpoint, prerequisites: [], dependencies: [], parameters: [], steps: ['Replay the saved fixture request'],
    successCriterion: 'Controlled other document is visible', reviewSteps: 'Compare identity and object ownership',
    recovery: 'Read-only fixture', verification: { status: 'verified', evidenceIds: [probeReceipt.id],
      controlReceiptId: control.id, probeReceiptId: probeReceipt.id } }
}

function findingInput(title, probeReceipt, controlReceipt) {
  const detail = readExecutionReceipt(store, sid, probeReceipt.id)
  return { title, severity: 'high', evidenceLevel: 'impact', proofKind: 'access', identity: 'fixture-user',
    impact: 'Controlled excluded fixture document is visible', evidence: probeReceipt.id, target: endpoint,
    requestPkt: detail.request, responsePkt: detail.responseHead + Buffer.from(detail.responseBodyBase64, 'base64').toString(),
    reproduction: JSON.stringify(reproduction(controlReceipt, probeReceipt)) }
}

try {
  startTaskPolicy(store, sid, { mode: 'regular', target: endpoint, budget: { toolCalls: 20, discoveryCalls: 3 } })
  const requests = [normal('normal-1', ''), probe('probe-1', 'other'), normal('normal-2', '?mode=own2'), probe('probe-2', 'other2')]
  saveTaskContext(store, sid, { assets: [{ id: 'a', url: endpoint, inScope: true, reachable: true }], requests, methods: [method] })
  stageMethodClassification(store, { schema: 'saker.method-classification/1', id: method.id, version: method.version,
    digest: 'b'.repeat(64), revision: 1, modules: ['exploit/sqli'], status: 'verified',
    source: { kind: 'manual', version: method.version, position: 'C23 fixture' } })

  const run = (requestId) => executeRecordedRequest(store, sid, {
    requestId, requestRevision: 'v1', methodId: method.id, methodVersion: method.version,
  })
  const control1 = await run('normal-1'), probe1 = await run('probe-1')
  const control2 = await run('normal-2'), probe2 = await run('probe-2')

  const first = registerFinding(store, sid, 'pentest', findingInput('real source one', probe1, control1))
  const second = registerFinding(store, sid, 'pentest', findingInput('real source two', probe2, control2))
  for (const [finding, control, probeReceipt] of [[first, control1, probe1], [second, control2, probe2]]) {
    const currentFinding = getFinding(store, sid, finding.id)
    recordImpactReview(store, sid, currentFinding, {
      receiptIds: [control.id, probeReceipt.id], permissionsConfirmed: true, impactConfirmed: true,
      note: 'Isolated fixture: independently checked the controlled document and ownership boundary.',
    }, 'desktop-action')
    updateFinding(store, sid, 'pentest', finding.id, { status: 'verified' })
    const current = getFinding(store, sid, finding.id)
    assert.equal(current.delivery.ready, true, JSON.stringify(current.delivery))
    assert.equal(current.executionEvidence.verified, true)
    assert.equal(current.executionEvidence.impactVerified, true)
  }

  let summary = outcomeSummary([getFinding(store, sid, first.id), getFinding(store, sid, second.id)])
  assert.equal(summary.confirmedFindings, 1)
  assert.equal(summary.outcomes[0].sources.length, 2)
  assert.deepEqual(summary.outcomes[0].sources.map(item => item.findingId).sort(), [first.id, second.id].sort())

  const review = (finding, decision) => {
    const current = getFinding(store, sid, finding.id)
    const state = readFindingEvidenceReviews(store, sid, current)
    saveFindingEvidenceReview(store, sid, {
      findingId: finding.id, requestId: 'c23-' + decision + '-' + finding.id, decision,
      note: 'C23 synthetic review', refs: [], expectedFindingRevision: state.findingRevision,
      expectedBasisDigest: state.basisDigest, expectedHeadSeq: 0,
    })
  }
  review(first, 'insufficient')
  summary = outcomeSummary([getFinding(store, sid, first.id), getFinding(store, sid, second.id)])
  assert.equal(summary.confirmedFindings, 1)
  assert.equal(summary.outcomes[0].sources.length, 1)
  review(second, 'insufficient')
  summary = outcomeSummary([getFinding(store, sid, first.id), getFinding(store, sid, second.id)])
  assert.equal(summary.confirmedFindings, 0)
  assert.equal(summary.incompleteRecords, 2)
  assert.equal(readFindingEvidenceReviews(store, sid, getFinding(store, sid, first.id)).reviewTotal, 1)
  assert.equal(readFindingEvidenceReviews(store, sid, getFinding(store, sid, second.id)).reviewTotal, 1)
  console.log('ok   C23 real host material groups two sources, then 1/0 with history retained')
} finally {
  store.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  fs.rmSync(home, { recursive: true, force: true })
}
