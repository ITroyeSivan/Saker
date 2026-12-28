// Read-only preview for migration/recovery reconciliation. It never writes
// findings, presentation metadata, reviews, notes or access records.
import { createHash } from 'node:crypto'
import { findingAccessAllowed, readFindingPresentationMeta } from './finding-presentation-store.js'
import { normalizeOriginalSeverity, normalizeRecordType, normalizeSourceKind } from './finding-presentation.js'

const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const states = ['review', 'needs-grade', 'confirmed', 'excluded', 'fixed', 'unknown']
const grades = ['critical', 'high', 'medium', 'low', 'none']

function emptyBuckets() {
  return {
    'confirmed-critical': 0, 'confirmed-high': 0, 'confirmed-medium': 0,
    'confirmed-low': 0, 'confirmed-none': 0,
    review: 0, 'needs-grade': 0, excluded: 0, fixed: 0, unknown: 0,
  }
}

function tableExists(store, table) {
  try { return !!store.db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name=?").get(table) } catch { return false }
}

function reviewPairConflict(history = []) {
  return history.length > 1
    && String(history[0]?.basisDigest || '') === String(history[1]?.basisDigest || '')
    && String(history[0]?.createdAt || '') === String(history[1]?.createdAt || '')
    && (history[0]?.decision !== history[1]?.decision
      || history[0]?.formalSeverity !== history[1]?.formalSeverity)
}

export function previewFindingReconciliation(store, { rootId = '' } = {}) {
  const owner = String(rootId || '')
  const where = owner ? 'WHERE session_id=?' : ''
  const args = owner ? [owner] : []
  const rows = store.db.prepare(`SELECT * FROM findings ${where} ORDER BY session_id, id`).all(...args)
  const sources = { formal: 0, sample: 0, unverified: 0 }
  const modes = {}
  const originalSeverity = { missing: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0 }
  const originalRatings = { high: emptyBuckets(), medium: emptyBuckets() }
  let currentSnapshots = 0, historicalSnapshots = 0, missingName = 0, missingSource = 0
  let titleIncomplete = 0, conflicts = 0, unassigned = 0, sampleExcluded = 0, attributableDecisions = 0
  const scopeTable = tableExists(store, 'saker_round_scopes')
  const roundTable = tableExists(store, 'saker_round_objects')
  const metaTable = tableExists(store, 'saker_finding_meta')
  const sourceMap = new Map()
  if (metaTable) {
    for (const row of store.db.prepare(`SELECT session_id,finding_id,source_kind,record_type,round_id FROM saker_finding_meta ${owner ? 'WHERE session_id=?' : ''}`).all(...args))
      sourceMap.set(row.session_id + '\0' + row.finding_id, row)
  }
  for (const row of rows) {
    const meta = readFindingPresentationMeta(store, row.session_id, row.id)
    const sourceRow = sourceMap.get(row.session_id + '\0' + row.id) || null
    const source = normalizeSourceKind(sourceRow?.source_kind)
    const recordType = normalizeRecordType(sourceRow?.record_type, row)
    sources[source] += 1
    if (!sourceRow || !sourceRow.source_kind) missingSource += 1
    const mode = String(row.mode || '')
    modes[mode] = (modes[mode] || 0) + 1
    const original = normalizeOriginalSeverity(row.severity)
    if (original) originalSeverity[original] += 1
    else originalSeverity.missing += 1
    if (!meta.nameLatest) missingName += 1
    const presentationTitle = meta.nameLatest?.name || {}
    if (!presentationTitle.entity || !presentationTitle.system || !presentationTitle.location || !presentationTitle.issueType)
      titleIncomplete += 1
    const conflict = reviewPairConflict(meta.formalHistory)
    if (conflict) conflicts += 1
    let roundKnown = false
    if (roundTable) {
      const mapped = store.db.prepare(`SELECT 1 AS found FROM saker_round_objects WHERE object_kind='finding' AND object_id=? AND root_id=? LIMIT 1`)
        .get(row.id, row.session_id)
      roundKnown = !!mapped
    }
    if (!roundKnown) unassigned += 1
    const findings = store.db.prepare(`SELECT 1 AS found FROM saker_round_objects WHERE object_kind='finding' AND object_id=? AND root_id=?`)
      .all(row.id, row.session_id)
    currentSnapshots += findings.length ? 1 : 0
    historicalSnapshots += Math.max(0, findings.length - 1)
    if (source === 'sample') sampleExcluded += 1
    if (source === 'formal' && meta.formalLatest) attributableDecisions += 1
    const formalIssue = source === 'formal' && recordType === 'issue'
      && findingAccessAllowed(store, row.session_id, row.id)
    if (formalIssue && (original === 'high' || original === 'medium')) {
      const bucket = originalRatings[original]
      const latest = meta.formalLatest
      let state = 'review'
      if (conflict) state = 'unknown'
      else if (!latest || latest.current === false || latest.stale || latest.revoked) state = 'review'
      else if (latest.disposition === 'excluded') state = 'excluded'
      else if (latest.disposition === 'fixed') state = 'fixed'
      else if (latest.decision === 'confirmed' && latest.issueConfirmed) state = 'confirmed'
      if (state === 'confirmed') {
        const severity = grades.includes(latest?.formalSeverity) ? latest.formalSeverity : null
        bucket[severity ? 'confirmed-' + severity : 'needs-grade'] += 1
      } else {
        bucket[states.includes(state) ? state : 'unknown'] += 1
      }
    }
  }
  const rawEntities = new Set(rows.map(row => String(row.session_id) + '\0' + String(row.target || '') + '\0' + String(row.title || ''))).size
  const preview = {
    scope: owner || 'all',
    writes: 0,
    rawRows: rows.length,
    uniqueEntities: rawEntities,
    currentSnapshots,
    historicalSnapshots,
    sources,
    modes,
    originalSeverity,
    missing: { source: missingSource, name: missingName, titleParts: titleIncomplete },
    conflicts,
    unassigned,
    sampleExcluded,
    attributableDecisions,
    originalRatings,
    totals: {
      high: Object.values(originalRatings.high).reduce((a, b) => a + b, 0),
      medium: Object.values(originalRatings.medium).reduce((a, b) => a + b, 0),
    },
  }
  return { ...preview, fingerprint: sha(preview) }
}

