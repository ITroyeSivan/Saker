// Local, user-editable finding notes. Notes are scoped to the exact
// root + round + finding and never modify the finding, evidence or reviews.
import { assertFindingEditable } from './finding-presentation-store.js'

export const FINDING_NOTES_SCHEMA = `CREATE TABLE IF NOT EXISTS saker_finding_notes (
 session_id TEXT NOT NULL, round_id TEXT NOT NULL, finding_id TEXT NOT NULL,
 body TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id, round_id, finding_id));`

const clean = value => String(value || '').trim().slice(0, 4000)

export function readFindingNote(store, sessionId, roundId, findingId) {
  const row = store.db.prepare(`SELECT body,revision,updated_at FROM saker_finding_notes
    WHERE session_id=? AND round_id=? AND finding_id=?`).get(String(sessionId || ''), String(roundId || ''), String(findingId || ''))
  return row ? { body: row.body, revision: Number(row.revision) || 1, updatedAt: row.updated_at } : { body: '', revision: 0, updatedAt: '' }
}

export function saveFindingNote(store, { sessionId, roundId, findingId, body, expectedRevision = 0, at = new Date().toISOString(), ctx = null }) {
  const sid = String(sessionId || '')
  const rid = String(roundId || '')
  const fid = String(findingId || '')
  if (!sid || !rid || !fid) throw Object.assign(new Error('缺少轮次或发现 ID'), { code: 'MISSING_PREREQUISITE' })
  assertFindingEditable(store, sid, fid, ctx)
  const next = clean(body)
  const current = readFindingNote(store, sid, rid, fid)
  if (Number(expectedRevision) !== Number(current.revision))
    throw Object.assign(new Error('备注已在另一个窗口更新'), {
      code: 'note-conflict', details: { current },
    })
  if (!next) {
    store.db.prepare('DELETE FROM saker_finding_notes WHERE session_id=? AND round_id=? AND finding_id=?')
      .run(sid, rid, fid)
    return { findingId: fid, note: { body: '', revision: Number(current.revision) + 1, updatedAt: at } }
  }
  const revision = Number(current.revision) + 1
  store.db.prepare(`INSERT INTO saker_finding_notes(session_id,round_id,finding_id,body,revision,updated_at)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(session_id,round_id,finding_id) DO UPDATE SET body=excluded.body,revision=excluded.revision,updated_at=excluded.updated_at`)
    .run(sid, rid, fid, next, revision, at)
  return { findingId: fid, note: { body: next, revision, updatedAt: at } }
}
