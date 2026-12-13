// Full context stays local; delivery contains only asset / check / status.
import { verificationBasis } from 'dsh-saker/verification-basis';
import { redactText } from './redaction.js';
export const CHECK_STATUSES = ['not-hit', 'not-applicable', 'blocked', 'not-tested'];
export const CHECK_LABELS = { 'not-hit': '已测未命中', 'not-applicable': '不适用', blocked: '受阻', 'not-tested': '未测' };
const FIELDS = ['assetId', 'entryId', 'endpoint', 'methodVersion', 'authContext', 'requestRevision'];
function text(value, field, limit = 2000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\u0000-\u001f]/.test(value)) throw new Error(field + ' must be a nonempty bounded single-line string');
  return value.trim();
}
export function normalizeCheck(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('check must be an object');
  const row = Object.fromEntries(FIELDS.map(field => [field, text(input[field], field)]));
  const endpoint = new URL(row.endpoint);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error('endpoint must be a credential-free HTTP(S) URL');
  endpoint.hash = ''; row.endpoint = endpoint.href;
  row.asset = text(input.asset ?? row.assetId, 'asset');
  row.check = text(input.check ?? row.entryId, 'check');
  if (!CHECK_STATUSES.includes(input.status)) throw new Error('invalid check status');
  row.status = input.status;
  row.executed = input.executed === true;
  row.requestValid = input.requestValid === true;
  row.observationValid = input.observationValid === true;
  row.supplementAttempts = input.supplementAttempts ?? 0;
  if (!Number.isInteger(row.supplementAttempts) || row.supplementAttempts < 0) throw new Error('invalid supplementAttempts');
  if (!Array.isArray(input.evidenceIds) || input.evidenceIds.length > 100) throw new Error('evidenceIds must be an array of at most 100 references');
  row.evidenceIds = [...new Set(input.evidenceIds.map(value => text(value, 'evidenceId', 500)))];
  row.reason = input.reason === undefined || input.reason === '' ? '' : text(input.reason, 'reason', 4000);
  if (input.verificationBasis !== undefined) {
    if (!/^saker-verification-basis\/1:[a-f0-9]{64}$/.test(input.verificationBasis)) throw new Error('invalid verification basis');
    row.verificationBasis = input.verificationBasis;
  }
  if (row.status === 'not-hit' && (!row.executed || !row.requestValid || !row.observationValid || !row.evidenceIds.length)) throw new Error('not-hit requires execution, valid request, valid observation and evidence');
  if (row.status === 'not-applicable' && !row.evidenceIds.length) throw new Error('not-applicable requires contradicting-condition evidence');
  if (row.status === 'blocked' && !row.reason) throw new Error('blocked requires a local reason');
  if (row.status === 'not-tested' && row.executed) throw new Error('executed check cannot be labelled not-tested');
  return row;
}
export function checkedKey(row) { return JSON.stringify(FIELDS.map(field => row[field])); }
function negativeResearchConflict(store, sessionId, row) {
  if (row.status !== 'not-hit' || !store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_hypotheses'").get()) return '';
  const studies = store.db.prepare('SELECT id,record FROM research_hypotheses WHERE session_id=?').all(sessionId);
  for (const study of studies) {
    const binding = JSON.parse(study.record).binding;
    if (binding.endpoint !== row.endpoint || binding.authContext !== row.authContext || binding.requestRevision !== row.requestRevision) continue;
    const saved = store.db.prepare('SELECT record FROM research_observations WHERE session_id=? AND hypothesis_id=? ORDER BY rowid DESC LIMIT 1').get(sessionId, study.id);
    if (!saved) continue;
    const last = JSON.parse(saved.record);
    if (row.entryId !== study.id && !row.evidenceIds.includes(last.id)) continue;
    if (last.evidenceOrigin === 'host-http-execution' && last.outcome === 'difference' && last.assessment?.outcome !== 'counterevidence') {
      return '比较尚未解释或仍支持疑点，不能登记为已测未命中。保留待复核线索；如需反证，用assess说明业务含义。observationId=' + last.id;
    }
  }
  return '';
}
function policyRoundId(store, sessionId) {
  try {
    const row = store.db.prepare("SELECT record FROM task_policy WHERE session_id=? AND parent_session=''").get(sessionId);
    const startedAt = Number(JSON.parse(row?.record || '{}').startedAt);
    return Number.isFinite(startedAt) && startedAt > 0 ? `${sessionId}:${startedAt}` : '';
  } catch { return ''; }
}
function resolveRound(store, sessionId, options = {}) {
  const supplied = Object.prototype.hasOwnProperty.call(options, 'roundId');
  const raw = supplied ? String(options.roundId ?? '').trim() : '';
  if (supplied && !raw) throw new Error('roundId must not be empty when provided');
  const current = policyRoundId(store, sessionId);
  if (!raw) return { roundId: current, attribution: current ? 'current-policy' : 'unattributed' };
  const prefix = sessionId + ':';
  if (!raw.startsWith(prefix)) throw new Error('roundId does not belong to this session');
  const suffix = raw.slice(prefix.length);
  const startedAt = Number(suffix);
  if (!Number.isSafeInteger(startedAt) || startedAt <= 0 || String(startedAt) !== suffix) throw new Error('roundId is invalid');
  if (raw === current) return { roundId: raw, attribution: 'current-policy' };
  const archived = store.db.prepare('SELECT 1 FROM task_rounds WHERE session_id=? AND started_at=?').get(sessionId, startedAt);
  if (!archived) throw new Error('roundId is unknown for this session');
  return { roundId: raw, attribution: 'archived-round' };
}
function rowFromRecord(store, sessionId, record, meta) {
  const row = JSON.parse(record);
  const conflict = negativeResearchConflict(store, sessionId, row);
  return conflict ? { ...row, status: 'blocked', reason: conflict, classificationCurrent: false, ...meta } : { ...row, ...meta };
}
export function saveChecks(store, sessionId, input, options = {}) {
  text(sessionId, 'sessionId', 500);
  if (!Array.isArray(input) || !input.length || input.length > 200) throw new Error('checks batch must contain 1..200 records');
  const rows = input.map(normalizeCheck);
  const keys = rows.map(checkedKey);
  if (new Set(keys).size !== keys.length) throw new Error('duplicate context in batch');
  const round = resolveRound(store, sessionId, options);
  if (round.attribution === 'archived-round')
    throw Object.assign(new Error('archived round is read only'), { code: 'round-read-only' });
  const now = new Date().toISOString();
  const currentGet = store.db.prepare('SELECT revision,record,attribution FROM checked_round_items WHERE session_id=? AND round_id=? AND context_key=?');
  const legacyGet = store.db.prepare('SELECT record FROM checked_items WHERE session_id=? AND context_key=?');
  const upsert = store.db.prepare(`INSERT INTO checked_round_items(
    session_id,round_id,context_key,revision,record,attribution,created_at,updated_at
  ) VALUES(?,?,?,?,?,?,?,?)
  ON CONFLICT(session_id,round_id,context_key) DO UPDATE SET
    revision=excluded.revision,record=excluded.record,attribution=excluded.attribution,updated_at=excluded.updated_at`);
  const appendRevision = store.db.prepare(`INSERT OR REPLACE INTO checked_round_revisions(
    session_id,round_id,context_key,revision,record,attribution,created_at
  ) VALUES(?,?,?,?,?,?,?)`);
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const snapshot = store.db.prepare('SELECT record FROM task_context WHERE session_id=?').get(sessionId);
    const context = snapshot ? JSON.parse(snapshot.record) : null;
    for (let i = 0; i < rows.length; i++) {
      const conflict = negativeResearchConflict(store, sessionId, rows[i]);
      if (conflict) throw new Error(conflict);
      // Ignore caller-supplied cache stamps. Bind to the current saved task evidence.
      delete rows[i].verificationBasis;
      const matching = (context?.checks || []).filter(check => checkedKey(check) === keys[i]);
      if (matching.length === 1) {
        const basis = verificationBasis(matching[0], context);
        if (basis) rows[i].verificationBasis = basis;
      }
      const current = currentGet.get(sessionId, round.roundId, keys[i]);
      if (options.expectedRevision !== undefined
        && Number(options.expectedRevision) !== Number(current?.revision || 0)) {
        throw Object.assign(new Error('check revision changed; reload before saving'), { code: 'checked-revision-conflict' });
      }
      const legacy = legacyGet.get(sessionId, keys[i]);
      const previous = current ? JSON.parse(current.record) : (legacy ? JSON.parse(legacy.record) : null);
      if (previous && rows[i].supplementAttempts < (previous.supplementAttempts || 0)) {
        throw new Error('supplement attempts cannot decrease for the same request identity and method revision');
      }
      const serialized = JSON.stringify(rows[i]);
      const same = !!current && JSON.stringify(JSON.parse(current.record)) === serialized;
      const revision = current ? Number(current.revision) + (same ? 0 : 1) : 1;
      upsert.run(sessionId, round.roundId, keys[i], revision, serialized, round.attribution, now, now);
      if (!same) appendRevision.run(sessionId, round.roundId, keys[i], revision, serialized, round.attribution, now);
      rows[i] = { ...rows[i], roundId: round.roundId, revision, attribution: round.attribution, updatedAt: now };
    }
    store.db.exec('COMMIT');
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
  return rows;
}
export function readChecks(store, sessionId, options = {}) {
  text(sessionId, 'sessionId', 500);
  const supplied = Object.prototype.hasOwnProperty.call(options, 'roundId');
  if (supplied) {
    const { roundId } = resolveRound(store, sessionId, options);
    return store.db.prepare(`SELECT context_key,round_id,revision,record,attribution,updated_at
      FROM checked_round_items WHERE session_id=? AND round_id=? ORDER BY context_key`)
      .all(sessionId, roundId)
      .map(row => rowFromRecord(store, sessionId, row.record, {
        contextKey: row.context_key, roundId: row.round_id, revision: Number(row.revision) || 1,
        attribution: row.attribution || '', updatedAt: row.updated_at,
      }));
  }
  const current = store.db.prepare(`SELECT context_key,round_id,revision,record,attribution,updated_at
    FROM checked_round_items WHERE session_id=? ORDER BY round_id,context_key`).all(sessionId)
    .map(row => rowFromRecord(store, sessionId, row.record, {
      contextKey: row.context_key, roundId: row.round_id, revision: Number(row.revision) || 1,
      attribution: row.attribution || '', updatedAt: row.updated_at,
    }));
  const legacy = store.db.prepare(`SELECT ci.context_key,ci.record,ci.updated_at,
      m.state AS migration_state,m.detail AS migration_detail
    FROM checked_items ci
    LEFT JOIN checked_legacy_migrations m
      ON m.session_id=ci.session_id AND m.context_key=ci.context_key
    WHERE ci.session_id=? AND COALESCE(m.state,'')<>'confirmed'
    ORDER BY ci.context_key`).all(sessionId).map(row => {
      try {
        return rowFromRecord(store, sessionId, row.record, {
          contextKey: row.context_key, roundId: '', revision: 1,
          attribution: 'legacy-unattributed', updatedAt: row.updated_at,
          migrationState: row.migration_state || '', migrationDetail: row.migration_detail || '',
        });
      } catch {
        return { asset: '', check: '', status: 'blocked', reason: '旧检查记录无法解析', roundId: '',
          revision: 1, attribution: 'legacy-corrupt', corrupt: true,
          contextKey: row.context_key, updatedAt: row.updated_at,
          migrationState: row.migration_state || '', migrationDetail: row.migration_detail || '' };
      }
    });
  return [...current, ...legacy].sort((left, right) => {
    const leftUnattributed = left.roundId ? 0 : 1, rightUnattributed = right.roundId ? 0 : 1;
    return leftUnattributed - rightUnattributed
      || String(left.roundId).localeCompare(String(right.roundId))
      || String(left.contextKey).localeCompare(String(right.contextKey))
      || Number(left.revision) - Number(right.revision);
  });
}
export function compactChecks(rows) {
  return rows.map(row => ({ asset: row.asset, check: row.check, status: CHECK_LABELS[row.status],
    roundId: row.roundId || '', attribution: row.attribution || '', revision: row.revision || 0 }));
}
export function renderCheckedTsv(rows) {
  // Redact each cell, remove row/column-breaking controls, then protect formulas.
  const cell = value => {
    let result = redactText(String(value ?? '')).replace(/[\t\r\n\u0000-\u001f]+/g, ' ').trim();
    if (/^[=+@-]/.test(result)) result = "'" + result;
    return result;
  };
  return '资产\t检查项\t状态\n' + compactChecks(rows)
    .map(row => [row.asset, row.check, row.status].map(cell).join('\t')).join('\n') + (rows.length ? '\n' : '');
}
