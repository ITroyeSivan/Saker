import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js';
import { saveChecks, readChecks, renderCheckedTsv } from '../plugins/dsh-redteam-results/lib/checked.js';
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js';
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js';
import { verificationBasis } from '../lib/verification-basis.mjs';
let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name); }
  catch (error) { failed++; console.log('FAIL ' + name + ': ' + error.message); }
}
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-checked-'));
process.env.DSH_HOME = home;
process.env.DSH_ATLAS_DB = path.join(home, 'unused-atlas.db');
const { apply, dispatch } = await import('../plugins/dsh-redteam-results/lib/index.js');
let store = openStore(path.join(home, 'redteam-results', 'results.db'));
const disposers = [];
const base = { assetId: 'a', asset: 'api.example.test', entryId: 'CVE-fixture', check: '受控检查',
  endpoint: 'https://api.example.test/input', methodVersion: 'v1', authContext: 'test-account-a', requestRevision: 'request-v1',
  status: 'not-hit', executed: true, requestValid: true, observationValid: true, evidenceIds: ['request', 'negative-control-response'] };
try {
  await test('checked records persist without becoming findings or crossing sessions', () => {
    saveChecks(store, 's1', [base]);
    assert.equal(readChecks(store, 's1').length, 1);
    assert.equal(readChecks(store, 's2').length, 0);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM findings').get().n, 0);
    store.close(); store = openStore(path.join(home, 'redteam-results', 'results.db'));
    assert.equal(readChecks(store, 's1')[0].authContext, base.authContext);
  });
  await test('not-hit refuses unexecuted invalid-request unavailable-observation or absent evidence', () => {
    for (const patch of [{ executed: false }, { requestValid: false }, { observationValid: false }, { evidenceIds: [] }]) {
      assert.throws(() => saveChecks(store, 'bad', [{ ...base, ...patch }]), /not-hit requires/);
    }
    assert.equal(readChecks(store, 'bad').length, 0);
  });
  await test('four statuses preserve untested blocked and contradicted conditions', () => {
    saveChecks(store, 'states', [base,
      { ...base, entryId: 'b', status: 'blocked', reason: '登录失效', requestValid: false },
      { ...base, entryId: 'c', status: 'not-applicable', executed: false, evidenceIds: ['module-disabled'] },
      { ...base, entryId: 'd', status: 'not-tested', executed: false, evidenceIds: [] }]);
    assert.throws(() => saveChecks(store, 'bad', [{ ...base, status: 'not-tested' }]), /executed check/);
    assert.throws(() => saveChecks(store, 'bad', [{ ...base, status: 'blocked' }]), /local reason/);
    assert.throws(() => saveChecks(store, 'bad', [{ ...base, status: 'not-applicable', evidenceIds: [] }]), /condition evidence/);
  });
  await test('same-context updates while identity method entry or baseline changes remain distinct', () => {
    saveChecks(store, 'contexts', [base]);
    saveChecks(store, 'contexts', [{ ...base, status: 'blocked', reason: '复核时账户失效' }]);
    assert.equal(readChecks(store, 'contexts').length, 1);
    for (const field of ['assetId', 'entryId', 'endpoint', 'methodVersion', 'authContext', 'requestRevision']) {
      saveChecks(store, 'contexts', [{ ...base, [field]: field === 'endpoint' ? base.endpoint + '/other' : base[field] + '-new' }]);
    }
    assert.equal(readChecks(store, 'contexts').length, 7);
  });
  await test('batch rejects partial invalid duplicate or oversized writes atomically', () => {
    assert.throws(() => saveChecks(store, 'atomic', [base, { ...base, entryId: 'b', status: 'unknown' }]));
    assert.throws(() => saveChecks(store, 'atomic', [base, base]), /duplicate/);
    assert.throws(() => saveChecks(store, 'atomic', Array(201).fill(base)), /1..200/);
    assert.equal(readChecks(store, 'atomic').length, 0);
  });
  await test('verification basis is derived from current context and cannot be chosen by the caller', () => {
    const bound = { ...base, status: 'blocked', reason: 'fixture identity unavailable', requestValid: true, conditions: [],
      baselineEvidenceIds: ['request'], methodReviewed: true };
    const context = {
      assets: [{ id: 'a', url: 'https://api.example.test/', inScope: true, reachable: true }],
      requests: [{ id: 'request', endpoint: base.endpoint, authContext: base.authContext, revision: base.requestRevision,
        kind: 'api', valid: true, request: 'GET /input HTTP/1.1\r\nHost: api.example.test\r\n\r\n',
        response: 'HTTP/1.1 200 OK\r\n\r\nfixture' }],
      methods: [{ id: base.entryId, version: base.methodVersion, reviewed: true }],
      checks: [bound],
    };
    saveTaskContext(store, 'basis', context);
    const saved = saveChecks(store, 'basis', [{ ...bound, verificationBasis: 'saker-verification-basis/1:' + '0'.repeat(64) }])[0];
    assert.equal(saved.verificationBasis, verificationBasis(bound, context));
  });
  await test('compact exports contain exactly three columns and never leak internal details', async () => {
    const result = await dispatch({}, store, 'checks.export', { sessionId: 'states' });
    assert.equal(result.filename, 'checked.tsv');
    assert.equal(result.text.trim().split('\n').length, 5);
    for (const line of result.text.trim().split('\n')) assert.equal(line.split('\t').length, 3);
    for (const value of [base.authContext, base.methodVersion, '登录失效', 'negative-control-response', 'requestRevision']) assert(!result.text.includes(value));
    for (const label of ['已测未命中', '受阻', '不适用', '未测']) assert(result.text.includes(label));
    const other = await dispatch({}, store, 'checks.list', { sessionId: 'empty' });
    assert.deepEqual(other.rows, []);
    await assert.rejects(dispatch({}, store, 'checks.export', {}), /sessionId/);
  });
  await test('unsafe endpoints TSV injection and malformed evidence are refused', () => {
    for (const patch of [{ endpoint: 'file:///secret' }, { endpoint: 'https://user:pass@example.test/' }, { check: 'a\tb' }, { evidenceIds: 'proof' }]) {
      assert.throws(() => saveChecks(store, 'bad', [{ ...base, ...patch }]));
    }
    assert(renderCheckedTsv([{ ...base, asset: '=SUM(1)' }]).includes("'=SUM(1)"));
  });
  await test('round reads isolate revisions and keep legacy rows unattributed', () => {
    const sid = 'rounds';
    startTaskPolicy(store, sid, { mode: 'regular', question: 'round fixture', budget: { workers: 0 } }, 1000);
    const row = { ...base, entryId: 'round-key', asset: 'demo.invalid', check: 'round check' };
    saveChecks(store, sid, [{ ...row, status: 'not-tested', executed: false, evidenceIds: [] }], { roundId: sid + ':1000' });
    store.db.prepare('INSERT INTO task_rounds(session_id,started_at,record) VALUES(?,?,?)')
      .run(sid, 1000, JSON.stringify({ startedAt: 1000, endedAt: 1060 }));
    const policyRow = store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(sid);
    const policy = JSON.parse(policyRow.record);
    policy.startedAt = 1060;
    store.db.prepare('UPDATE task_policy SET record=? WHERE session_id=?').run(JSON.stringify(policy), sid);
    saveChecks(store, sid, [{ ...row, status: 'blocked', reason: 'fixture blocked', executed: false, evidenceIds: [] }], { roundId: sid + ':1060' });
    const a = readChecks(store, sid, { roundId: sid + ':1000' });
    const b = readChecks(store, sid, { roundId: sid + ':1060' });
    assert.equal(a.length, 1);
    assert.equal(a[0].status, 'not-tested');
    assert.equal(b.length, 1);
    assert.equal(b[0].status, 'blocked');
    assert.deepEqual(readChecks(store, sid).map(item => item.roundId).sort(), [sid + ':1000', sid + ':1060']);
    const revisionBefore = Number(b[0].revision);
    saveChecks(store, sid, [{ ...row, status: 'blocked', reason: 'fixture blocked v2', executed: false, evidenceIds: [] }], { roundId: sid + ':1060' });
    const revised = readChecks(store, sid, { roundId: sid + ':1060' })[0];
    assert.equal(revised.revision, revisionBefore + 1);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM checked_round_revisions WHERE session_id=? AND round_id=?').get(sid, sid + ':1060').n, 2);
    assert.throws(() => saveChecks(store, sid, [{ ...row, status: 'not-tested', executed: false, evidenceIds: [] }],
      { roundId: sid + ':1060', expectedRevision: revisionBefore }), error => error.code === 'checked-revision-conflict');
    store.db.prepare('INSERT INTO checked_items(session_id,context_key,record,updated_at) VALUES(?,?,?,?)')
      .run(sid, 'legacy-key', JSON.stringify({ ...base, entryId: 'legacy', asset: 'legacy.invalid',
        check: 'legacy check', status: 'not-tested', executed: false, evidenceIds: [] }), new Date().toISOString());
    const withLegacy = readChecks(store, sid);
    assert.equal(withLegacy.length, 3);
    assert.equal(withLegacy.filter(item => item.attribution === 'legacy-unattributed').length, 1);
    assert.equal(readChecks(store, sid, { roundId: sid + ':1060' }).length, 1);
    assert.throws(() => readChecks(store, sid, { roundId: sid + ':9999' }), /unknown/);
    assert.throws(() => readChecks(store, sid, { roundId: 'other:1000' }), /belong/);
    assert.throws(() => readChecks(store, sid, { roundId: '' }), /must not be empty/);
    assert.throws(() => readChecks(store, sid, { roundId: sid + ':abc' }), /invalid/);
    assert.throws(() => saveChecks(store, sid, [{ ...row, status: 'not-tested', executed: false, evidenceIds: [] }],
      { roundId: sid + ':1000' }), error => error.code === 'round-read-only');
    assert.equal(readChecks(store, sid, { roundId: sid + ':1000' })[0].status, 'not-tested');
    assert.equal(readChecks(store, sid, { roundId: sid + ':1060' })[0].status, 'blocked');
    const reopened = openStore(path.join(home, 'redteam-results', 'results.db'));
    try { assert.equal(readChecks(reopened, sid).length, 3); } finally { reopened.close(); }
  });
  await test('concurrent writers cannot silently overwrite a confirmed revision', () => {
    const second = openStore(path.join(home, 'redteam-results', 'results.db'));
    try {
      const row = { ...base, entryId: 'concurrent', asset: 'demo.invalid', check: 'concurrent check' };
      saveChecks(store, 'concurrent', [{ ...row, status: 'not-tested', executed: false, evidenceIds: [] }]);
      const revision = readChecks(store, 'concurrent')[0].revision;
      saveChecks(store, 'concurrent', [{ ...row, status: 'blocked', reason: 'first writer', executed: false, evidenceIds: [] }],
        { expectedRevision: revision });
      assert.throws(() => saveChecks(second, 'concurrent', [{ ...row, status: 'blocked', reason: 'second writer', executed: false, evidenceIds: [] }],
        { expectedRevision: revision }), error => error.code === 'checked-revision-conflict');
      assert.equal(readChecks(store, 'concurrent')[0].reason, 'first writer');
    } finally { second.close(); }
  });
  await test('legacy checked rows are classified without pretending corruption is readable', () => {
    store.db.prepare('INSERT INTO checked_items(session_id,context_key,record,updated_at) VALUES(?,?,?,?)')
      .run('rounds', 'legacy-key-2', JSON.stringify({ ...base, entryId: 'legacy-2', asset: 'legacy2.invalid',
        check: 'legacy check 2', status: 'not-tested', executed: false, evidenceIds: [] }), new Date().toISOString());
    store.db.prepare('INSERT INTO checked_items(session_id,context_key,record,updated_at) VALUES(?,?,?,?)')
      .run('rounds', 'legacy-corrupt', '{not-json', new Date().toISOString());
    const rows = readChecks(store, 'rounds');
    assert.equal(rows.filter(row => row.attribution === 'legacy-unattributed').length, 2);
    assert.equal(rows.filter(row => row.attribution === 'legacy-corrupt').length, 1);
    assert.equal(rows.filter(row => row.attribution === 'legacy-corrupt')[0].status, 'blocked');
  });
  await test('TSV redacts inline credentials and protects cells', () => {
    const row = { ...base, asset: 'demo.invalid/?token=SYNTH_ASSET_42', check: 'label api_key=SYNTH_CHECK_42' };
    const tsv = renderCheckedTsv([row]);
    assert(!tsv.includes('SYNTH_ASSET_42'));
    assert(!tsv.includes('SYNTH_CHECK_42'));
    assert(tsv.includes('demo.invalid') && tsv.includes('label'));
    assert.equal(tsv.trimEnd().split('\n').length, 2);
    for (const line of tsv.trimEnd().split('\n')) assert.equal(line.split('\t').length, 3);
    const risky = renderCheckedTsv([{ ...base, asset: '\t=SUM(1)', check: 'a\tb\nc' }]);
    const cells = risky.trimEnd().split('\n')[1].split('\t');
    assert.equal(cells.length, 3);
    assert(cells[0].startsWith("'=SUM"));
    assert(!cells[1].includes('\n'));
  });
  await test('registered checked tool uses actual current pentest session and supports readback', async () => {
    const tools = new Map();
    apply({ tools: { register: tool => tools.set(tool.name, tool) }, effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); }, webServer: { register: () => () => {} } });
    const tool = tools.get('redteam_checks');
    const exec = { agent: { session: { id: 'tool', header: { agentPreset: 'pentest' } } } };
    const result = await tool.execute({ records: JSON.stringify([{ ...base, sessionId: 'attacker-supplied' }]) }, exec);
    assert.equal(result.ok, true);
    assert.equal(readChecks(store, 'attacker-supplied').length, 0);
    assert.equal((await tool.execute({}, exec)).rows.length, 1);
    assert.equal((await tool.execute({ records: '{' }, exec)).ok, false);
    assert.equal((await tool.execute({}, { agent: { session: { id: 'tool', header: { agentPreset: 'code-audit' } } } })).ok, false);
  });
  await test('checked UI actions read current session and download the server TSV, surfacing failures', async () => {
    const source = fs.readFileSync(new URL('../plugins/dsh-redteam-results/lib/client.js', import.meta.url), 'utf8');
    const component = source.slice(source.indexOf('function CheckedList('), source.indexOf('function ModePage('));
    const state = [], downloads = [], archives = [], calls = [];
    let failing = false;
    const context = { useState: value => { const slot = [value]; state.push(slot); return [value, next => { slot[0] = next; }]; },
      React: { createElement: (type, props, ...children) => ({ type, props, children }) }, Btn: 'button',
      api: async (endpoint, payload) => { calls.push([endpoint, payload]); if (failing) return { ok: false, error: 'Fixture denied' }; return dispatch({}, store, endpoint, payload); },
      download: (...args) => downloads.push(args), downloadArchive: (...args) => archives.push(args) };
    runInNewContext(component + '; this.component = CheckedList;', context);
    const tree = context.component({ sessionId: 'states' });
    const button = label => {
      const pending = [tree];
      while (pending.length) {
        const node = pending.shift();
        if (node && node.type === 'button' && node.children.includes(label)) return node;
        if (node && Array.isArray(node.children)) pending.push(...node.children);
      }
      throw new Error('button not found: ' + label);
    };
    await button('读取检查记录').props.onClick();
    assert.equal(state[0][0].length, 4);
    await button('导出检查清单').props.onClick();
    assert.equal(downloads[0][0], 'checked.tsv');
    assert.equal(downloads[0][1], renderCheckedTsv(readChecks(store, 'states')));
    assert.equal(calls[1][1].sessionId, 'states');
 await button('导出本会话完整报告包').props.onClick();
    assert.equal(archives[0][0], 'saker-delivery.zip');
    assert.equal(Buffer.from(archives[0][1], 'base64').readUInt32LE(0), 0x04034b50);
    failing = true;
    await button('导出检查清单').props.onClick();
    assert.equal(state[1][0], 'Fixture denied');
    assert.equal(downloads.length, 1);
  });
} finally {
  for (const dispose of disposers.reverse()) await dispose();
   store.close(); fs.rmSync(home, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
