import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { openStore, registerFinding, updateFinding, getFinding, listFindings, computeStats } from '../plugins/dsh-redteam-results/lib/store.js';
import { deliveryMaterialDigest } from '../plugins/dsh-redteam-results/lib/delivery.js';
import { saveChecks } from '../plugins/dsh-redteam-results/lib/checked.js';
import { buildDeliveryFiles, zipDelivery, redactCredentials } from '../plugins/dsh-redteam-results/lib/bundle.js';
import { importPastedMaterial } from '../plugins/dsh-redteam-results/lib/materials-import.js';
import { recordImpactReview } from '../plugins/dsh-redteam-results/lib/impact-reviews.js';
let failed = 0;
async function test(name, fn) { try { await fn(); console.log('ok   ' + name); } catch (error) { failed++; console.log('FAIL ' + name + ': ' + error.message); } }
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-bundle-'));
process.env.DSH_HOME = home; process.env.DSH_ATLAS_DB = path.join(home, 'unused-atlas.db');
const { apply, dispatch } = await import('../plugins/dsh-redteam-results/lib/index.js');
const store = openStore(path.join(home, 'redteam-results', 'results.db')), disposers = [];
const method = { kind: 'script', mechanism: 'controlled-fixture-impact', methodVersion: 'v1', endpoint: 'https://fixture.test/input',
  prerequisites: ['Authorized fixture identity'], dependencies: ['Python standard library'], parameters: ['Read TEST_IDENTITY from environment'],
  code: 'import os\nprint(os.environ["TEST_IDENTITY"])\n', language: 'python', runCommand: 'python finding-1.py',
  successCriterion: 'Observed fixture execution marker, absent in negative control', reviewSteps: 'Repeat with independent marker and control', recovery: 'Fixture has no persistent effect',
  verification: { status: 'verified', evidenceIds: ['fixture-response'] } };
const input = { title: 'Controlled fixture', severity: 'high', type: 'RCE', target: 'https://fixture.test', evidenceLevel: 'impact', proofKind: 'execution',
  impact: 'Recorded fixture execution', evidence: 'fixture-response', reproduction: JSON.stringify(method),
  requestPkt: 'POST /input?token=query-secret HTTP/1.1\nCookie: sid=cookie-secret\nAuthorization: Bearer auth-secret\n\n{"password":"body-secret"}',
  responsePkt: 'HTTP/1.1 200 OK\nSet-Cookie: sid=response-secret\n\nfixture-marker' };
const review = { status: 'verified', secondRating: 'high', secondRatingNote: 'Independent fixture replay produced the execution marker while the negative control did not.' };
const confirmed = session => { const row = registerFinding(store, session, 'pentest', input); return updateFinding(store, session, 'pentest', row.id, review); };
// Internal verdict fixture tests serialization only, not host execution or impact.
const formatterFixture = row => ({
  ...row,
  executionEvidence: { verified: true, impactVerified: true, binding: deliveryMaterialDigest(row) },
  evidenceReferenceValidation: { refs: [], missing: [], reproductionMissing: [], host: true, user: false },
  judgmentValidation: { host: true, user: false },
});
function zipContents(bytes) {
  const archive = path.join(home, 'verification.zip'); fs.writeFileSync(archive, bytes);
  const command = `Add-Type -AssemblyName System.IO.Compression.FileSystem; $archive = [System.IO.Compression.ZipFile]::OpenRead($env:SAKER_ARCHIVE); try { $result = @($archive.Entries | ForEach-Object { $stream = $_.Open(); $memory = New-Object System.IO.MemoryStream; try { $stream.CopyTo($memory); @{name=$_.FullName; content=[Convert]::ToBase64String($memory.ToArray())} } finally { $stream.Dispose(); $memory.Dispose() } }); ConvertTo-Json -InputObject $result -Compress } finally { $archive.Dispose() }`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { encoding: 'utf8', env: { ...process.env, SAKER_ARCHIVE: archive } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return Object.fromEntries(JSON.parse(result.stdout.trim()).map(row => [row.name, Buffer.from(row.content, 'base64').toString('utf8')]));
}
try {
  const stored = confirmed('s1'), row = formatterFixture(stored);
  await test('formatter verdict fixture contains script instructions evidence and three-column checks without attesting execution', () => {
    assert.equal(getFinding(store, 's1', stored.id).delivery.ready, false);
    assert(getFinding(store, 's1', stored.id).delivery.gaps.includes('host-execution-evidence-missing'));
    const bundle = buildDeliveryFiles([row], []);
    assert.equal(bundle.confirmedFindings, 1);
    assert.equal(bundle.files['delivery/repro/finding-1/finding-1.py'], method.code);
    for (const text of [method.endpoint, method.methodVersion, method.successCriterion, method.recovery]) assert(bundle.files['delivery/repro/finding-1.md'].includes(text));
    assert(bundle.files['delivery/evidence/finding-1-response.txt'].includes('fixture-marker'));
    assert.equal(bundle.files['delivery/checked.tsv'], '资产\t检查项\t状态\n');
  });
  await test('non-discovery list and groups responses expose a revision that changes with the underlying rows', async () => {
    const sessionId = 'compat-query-revision'
    const created = registerFinding(store, sessionId, 'code-audit', {
      title: '版本探针', severity: 'medium', target: 'https://compat.example',
    })
    const listFirst = await dispatch({}, store, 'findings.list', {
      sessionId, scope: 'session', mode: 'code-audit', page: 1, pageSize: 50,
    })
    assert.equal(typeof listFirst.query?.revision, 'string', 'non-discovery findings.list must expose query.revision')
    assert(listFirst.query.revision.length > 0, 'non-discovery findings.list revision must not be empty')
    const groupsFirst = await dispatch({}, store, 'findings.groups', {
      sessionId, scope: 'session', mode: 'code-audit',
    })
    assert.equal(typeof groupsFirst.query?.revision, 'string', 'non-discovery findings.groups must expose query.revision')
    const allFirst = await dispatch({}, store, 'findings.list', {
      sessionId, scope: 'all', mode: 'code-audit', page: 1, pageSize: 50,
    })
    assert.equal(typeof allFirst.query?.revision, 'string', 'scope=all non-discovery list must expose query.revision')
    updateFinding(store, sessionId, 'code-audit', created.id, { title: '版本探针已更新' })
    const listSecond = await dispatch({}, store, 'findings.list', {
      sessionId, scope: 'session', mode: 'code-audit', page: 1, pageSize: 50,
    })
    assert.notEqual(listSecond.query.revision, listFirst.query.revision, 'revision must change after a row update')
  });
  await test('ready sample and unverified sources stay out of formal delivery outcomes', async () => {
    const makeReady = (sessionId, title, sourceKind) => {
      const material = importPastedMaterial(store, sessionId, {
        text: `${title}\nCONTROLLED-MATERIAL-${sessionId}`,
        name: `${sessionId}-material.txt`,
      }, { home: path.join(home, 'materials') })
      const method = {
        kind: 'analysis', mechanism: `controlled-read-${sessionId}`, methodVersion: 'v1',
        steps: ['Open the saved material', 'Re-read the original bytes and note the ownership boundary'],
        successCriterion: 'Controlled material supports the recorded delivery finding',
        reviewSteps: 'Re-open the material and identity fields before delivery',
        verification: { status: 'verified', evidenceIds: [material.id] },
        judgment: { source: 'user', basis: 'Operator reviewed the saved controlled material and boundary.' },
      }
      const finding = registerFinding(store, sessionId, 'pentest', {
        title, severity: 'high', target: 'https://delivery.example', sourceKind, recordType: 'issue',
        evidenceLevel: 'impact', proofKind: 'other-impact', impact: 'Controlled delivery impact',
        evidence: material.id, evidenceRefs: [{ kind: 'file', id: material.id }],
        reproduction: JSON.stringify(method),
      })
      let current = getFinding(store, sessionId, finding.id)
      recordImpactReview(store, sessionId, current, {
        receiptIds: [], permissionsConfirmed: true, impactConfirmed: true,
        note: 'Reviewed saved material, object ownership and delivery boundary.',
      }, 'desktop-action')
      updateFinding(store, sessionId, 'pentest', finding.id, { status: 'verified' })
      current = getFinding(store, sessionId, finding.id)
      return { finding: current, material }
    }
    const sessionId = 'delivery-source-separation'
    const sample = makeReady(sessionId, 'I 样例高危原始题', 'sample')
    assert.equal(sample.finding.delivery.ready, true, 'sample fixture must be delivery-ready: ' + JSON.stringify(sample.finding.delivery.gaps))
    const unverified = makeReady(sessionId, 'U 未核来源高危原始题', 'unverified')
    assert.equal(unverified.finding.delivery.ready, true, 'unverified fixture must be delivery-ready: ' + JSON.stringify(unverified.finding.delivery.gaps))
    const preview = await dispatch({}, store, 'delivery.bundle', { sessionId, preview: true })
    assert.equal(preview.confirmedFindings, 0, 'sample source must not become a confirmed formal outcome')
    assert.equal(preview.incompleteRecords, 0, 'sample source must not be counted as an incomplete formal record')
    assert(!String(preview.preview || '').includes('I 样例高危原始题'), 'sample title leaked into formal delivery preview')
    assert(!String(preview.preview || '').includes('U 未核来源高危原始题'), 'unverified title leaked into formal delivery preview')
    const formalSession = 'delivery-source-formal'
    const formal = makeReady(formalSession, 'E 正式交付原始题', 'formal')
    assert.equal(formal.finding.delivery.ready, true, 'formal fixture must be delivery-ready')
    const formalPreview = await dispatch({}, store, 'delivery.bundle', { sessionId: formalSession, preview: true })
    assert.equal(formalPreview.confirmedFindings, 1, 'formal ready record must remain deliverable')
    assert(String(formalPreview.preview || '').includes('E 正式交付原始题'))
  });
  await test('store delivery filters and stats keep sample and unverified records out of formal buckets', async () => {
    const sessionId = 'delivery-store-source-separation'
    registerFinding(store, sessionId, 'pentest', {
      title: '正式未完成记录', severity: 'high', target: 'https://store-delivery.example', sourceKind: 'formal',
    })
    registerFinding(store, sessionId, 'pentest', {
      title: '样例未完成记录', severity: 'high', target: 'https://store-delivery.example', sourceKind: 'sample',
    })
    registerFinding(store, sessionId, 'pentest', {
      title: '未核来源未完成记录', severity: 'high', target: 'https://store-delivery.example', sourceKind: 'unverified',
    })
    const incomplete = listFindings(store, sessionId, 'pentest', { delivery: 'incomplete', page: 1, pageSize: 50 })
    assert.equal(incomplete.total, 1, 'only formal incomplete records may reach the formal delivery filter')
    assert.equal(incomplete.rows[0].title, '正式未完成记录')
    const ready = listFindings(store, sessionId, 'pentest', { delivery: 'ready', page: 1, pageSize: 50 })
    assert.equal(ready.total, 0, 'sample or unverified records must never become ready formal outcomes')
    const stats = computeStats(store, sessionId, 'pentest')
    assert.equal(stats.delivery.incomplete, 1, 'delivery stats must exclude sample and unverified records')
    assert.equal(stats.delivery.ready, 0, 'delivery stats must keep ready formal count at zero')
  });
  await test('shareable bundle redacts common credentials without modifying local evidence', () => {
    const text = Object.values(buildDeliveryFiles([row], []).files).join('\n');
    for (const secret of ['query-secret', 'cookie-secret', 'auth-secret', 'body-secret', 'response-secret']) assert(!text.includes(secret));
    assert(row.requestPkt.includes('cookie-secret'));
    assert(redactCredentials('password=form-secret&x=1').includes('password=[已遮蔽]'));
  });
  await test('literal credential scripts are refused while environment inputs remain intact', () => {
    for (const code of ['token = "literal-secret"', 'headers = {"Cookie": "sid=literal-secret"}', 'curl -H "Cookie: sid=literal-secret" https://fixture.test/', 'curl https://u:p@fixture.test/']) {
      assert.throws(() => buildDeliveryFiles([formatterFixture({ ...row, reproduction: JSON.stringify({ ...method, code }) })], []), /literal credential/);
    }
    assert.equal(buildDeliveryFiles([row], []).files['delivery/repro/finding-1/finding-1.py'], method.code);
  });
  await test('saved script filename and execution directory match its command instead of invented names', () => {
    const custom = { ...method, runCommand: 'python actual-script.py --target https://fixture.test/' };
    const files = buildDeliveryFiles([formatterFixture({ ...row, reproduction: JSON.stringify(custom) })], []).files;
    assert.equal(files['delivery/repro/finding-1/actual-script.py'], method.code);
    assert(files['delivery/repro/finding-1.md'].includes('运行目录：repro/finding-1/'));
    for (const patch of [{ runCommand: 'python -c "print(1)"' }, { scriptFilename: '../escape.py' }, { scriptFilename: 'CON.py', runCommand: 'python CON.py' }]) {
      assert.throws(() => buildDeliveryFiles([formatterFixture({ ...row, reproduction: JSON.stringify({ ...method, ...patch }) })], []), /scriptFilename/);
    }
  });
  await test('pending callback and duplicate findings cannot inflate or pollute the effective report', () => {
    const bundle = buildDeliveryFiles([row, { ...row, id: 'duplicate' }, { ...row, id: 'pending', status: 'pending' }, { ...row, id: 'callback', proofKind: 'interaction' }], []);
    assert.equal(bundle.confirmedFindings, 1); assert.equal(bundle.incompleteRecords, 2);
    assert.equal(Object.keys(bundle.files).filter(name => name.endsWith('.py')).length, 1);
  });
  await test('empty findings yield truthful compact delivery and not-run methods keep their status', () => {
    assert(buildDeliveryFiles([], []).files['delivery/findings.md'].includes('本轮未确认有效漏洞'));
    const pending = formatterFixture({ ...stored, reproduction: JSON.stringify({ ...method, verification: { status: 'not-run', evidenceIds: [] } }) });
    const bundle = buildDeliveryFiles([pending], []);
    assert.equal(bundle.confirmedFindings, 0);
    assert.equal(bundle.incompleteRecords, 1);
    assert(!Object.keys(bundle.files).some(name => name.startsWith('delivery/repro/')));
  });
  await test('incomplete malformed or cross-entry HTTP evidence never counts as a confirmed effect', () => {
    for (const patch of [{ requestPkt: '' }, { responsePkt: '' }, { requestPkt: 'I ran the exploit successfully' },
      { requestPkt: 'POST /another-entry HTTP/1.1\r\nHost: fixture.test\r\n\r\nmarker' },
      { requestPkt: 'POST /input HTTP/1.1\r\nHost: another.test\r\n\r\nmarker' }]) {
      const changed = formatterFixture({ ...stored, ...patch });
      const bundle = buildDeliveryFiles([changed], []);
      assert.equal(bundle.confirmedFindings, 0, JSON.stringify(patch));
      assert(!Object.keys(bundle.files).some(name => name.startsWith('delivery/repro/')), JSON.stringify(patch));
    }
  });
  await test('host execution evidence remains mandatory for a ready delivery', () => {
    assert(getFinding(store, 's1', stored.id).delivery.gaps.includes('host-execution-evidence-missing'));
    const claimed = { ...stored, executionEvidence: undefined };
    assert.equal(buildDeliveryFiles([claimed], []).confirmedFindings, 0);
  });
  await test('automatic host verification can deliver without a mandatory independent review', () => {
    const automaticallyVerified = formatterFixture({ ...row, secondRating: undefined, secondRatingNote: undefined });
    const bundle = buildDeliveryFiles([automaticallyVerified], []);
    assert.equal(bundle.confirmedFindings, 1);
    assert.equal(bundle.files['delivery/findings.md'].includes('独立复核：undefined'), false);
  });
  await test('standard Windows ZIP reader recovers every bundled UTF8 file byte-for-byte', () => {
    const files = buildDeliveryFiles([row], []).files;
    assert.deepEqual(zipContents(zipDelivery(files)), files);
  });
  await test('libarchive (tar) extracts the same archive byte-for-byte, independent of both writers', () => {
    // 上面那条用 .NET 读；这条换成 libarchive（Windows 自带 tar.exe）——
    // 与插件的写端、与 .NET 的读端都是不同实现，两边都能无损取回才算"归档可恢复"。
    const files = buildDeliveryFiles([row], []).files;
    const archive = path.join(home, 'libarchive-drill.zip');
    const out = path.join(home, 'libarchive-drill-out');
    fs.writeFileSync(archive, zipDelivery(files));
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(out, { recursive: true });
    const result = spawnSync('tar', ['-xf', archive, '-C', out], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    for (const [name, text] of Object.entries(files)) {
      assert.equal(fs.readFileSync(path.join(out, name), 'utf8'), text, `libarchive round-trip mismatch: ${name}`);
    }
  });
  await test('the delivery bundle is a redacted delivery artifact, not a backup to restore originals from', () => {
    const bundle = buildDeliveryFiles([row], []).files;
    // 本地原始证据里有凭据，交付包里必须已经脱敏 —— 也就是说它**不是**原件的副本。
    assert(row.requestPkt.includes('cookie-secret'), 'fixture must carry a credential for this boundary to mean anything');
    assert(!bundle['delivery/evidence/finding-1-request.txt'].includes('cookie-secret'));
    assert.notEqual(bundle['delivery/evidence/finding-1-request.txt'], row.requestPkt,
      'a shareable bundle must differ from the local evidence it came from');
    // 设计后果（写在这里防止以后有人拿它当备份）：要"恢复原件"必须另做一个不脱敏的归档格式，
    // 不能把 delivery/ 这个交付格式当 restore 源。
  });
  await test('the independent round-trip detects a corrupted archive instead of rubber-stamping it', () => {
    // 证明上面那条"取回一致"不是空断言：把第一个条目的数据字节翻掉，取回的内容必须对不上。
    const files = buildDeliveryFiles([row], []).files;
    const firstName = Object.keys(files)[0];
    const corrupted = Buffer.from(zipDelivery(files));
    const dataAt = 30 + Buffer.byteLength(firstName, 'utf8');
    corrupted[dataAt] = corrupted[dataAt] ^ 0xff;
    const file = path.join(home, 'corrupt-drill.zip');
    const out = path.join(home, 'corrupt-drill-out');
    fs.writeFileSync(file, corrupted);
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(out, { recursive: true });
    spawnSync('tar', ['-xf', file, '-C', out], { encoding: 'utf8' });
    const extracted = path.join(out, firstName);
    assert.notEqual(fs.existsSync(extracted) ? fs.readFileSync(extracted, 'utf8') : null, files[firstName],
      'a corrupted archive must not compare equal to the original');
  });
  await test('archive refuses traversal absolute paths and excessive contents', () => {
    for (const name of ['delivery/../escape', 'C:/escape', 'delivery/a\\b', 'delivery/a:b']) assert.throws(() => zipDelivery({ [name]: 'x' }), /unsafe/);
    assert.throws(() => zipDelivery({ 'delivery/huge': 'x'.repeat(32 * 1024 * 1024 + 1) }), /size limit/);
  });
  await test('bundle endpoint isolates session data and current-session tool writes a usable unique artifact', async () => {
    const check = { assetId: 'a', entryId: 'check', endpoint: method.endpoint, methodVersion: 'v1', authContext: 'fixture', requestRevision: 'r1', status: 'not-tested', evidenceIds: [] };
    saveChecks(store, 's1', [check]);
    const bundle = await dispatch({}, store, 'delivery.bundle', { sessionId: 's1' });
    assert.equal(bundle.confirmedFindings, 0); assert.equal(bundle.checkedCount, 1);
    assert(zipContents(Buffer.from(bundle.archive, 'base64'))['delivery/checked.tsv'].includes('未测'));
    const preview = await dispatch({}, store, 'delivery.bundle', { sessionId: 's1', preview: true });
    assert.equal(preview.archive, null);
    assert.equal(typeof preview.snapshot, 'string');
    assert.equal(preview.snapshot.length, 64);
    assert.ok(preview.fileIndex.every(item => item.path.startsWith('delivery/') && /^[0-9a-f]{64}$/.test(item.sha256)));
    const downloaded = await dispatch({}, store, 'delivery.bundle', { sessionId: 's1', expectedSnapshot: preview.snapshot });
    assert.equal(typeof downloaded.archive, 'string');
    saveChecks(store, 's1', [{ ...check, status: 'blocked', reason: 'preview stale fixture' }]);
    await assert.rejects(dispatch({}, store, 'delivery.bundle', { sessionId: 's1', expectedSnapshot: preview.snapshot }),
      /内容已变化/);
    const refreshed = await dispatch({}, store, 'delivery.bundle', { sessionId: 's1', preview: true });
    const redownloaded = await dispatch({}, store, 'delivery.bundle', {
      sessionId: 's1', expectedSnapshot: refreshed.snapshot,
    });
    assert.equal(redownloaded.ok, true);
    assert.equal(zipContents(Buffer.from(redownloaded.archive, 'base64'))['delivery/checked.tsv']
      .includes('受阻'), true);
    saveChecks(store, 's1', [check]);
    assert.equal((await dispatch({}, store, 'delivery.bundle', { sessionId: 'other' })).confirmedFindings, 0);
    await assert.rejects(dispatch({}, store, 'delivery.bundle', {}), /sessionId/);
    const tools = new Map();
    apply({ tools: { register: tool => tools.set(tool.name, tool) }, effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); }, webServer: { register: () => () => {} } });
    const tool = tools.get('redteam_delivery');
    const exec = { agent: { session: { id: 's1', header: { agentPreset: 'pentest', cwd: pathToFileURL(home).href } } } };
    const first = await tool.execute({}, exec), second = await tool.execute({}, exec);
    assert.equal(first.ok, true, first.error); assert.notEqual(first.path, second.path);
    assert.equal(path.dirname(first.path), fs.realpathSync(home));
    assert.deepEqual(zipContents(fs.readFileSync(first.path)), zipContents(Buffer.from(bundle.archive, 'base64')));
    assert.equal((await tool.execute({}, { agent: { session: { id: 's1', header: { agentPreset: 'pentest' } } } })).ok, false);
    assert.equal((await tool.execute({}, { agent: { session: { id: 's1', header: { agentPreset: 'code-audit', cwd: home } } } })).ok, false);
  });
  await test('browser archive download reconstructs binary bytes before creating the download', () => {
    const source = fs.readFileSync(new URL('../plugins/dsh-redteam-results/lib/client.js', import.meta.url), 'utf8');
    const start = source.indexOf('function downloadArchive('), end = source.indexOf('//#region 导出生成器', start);
    let received;
    const context = { atob: value => Buffer.from(value, 'base64').toString('binary'), Uint8Array, download: (...args) => { received = args; } };
    runInNewContext(source.slice(start, end) + '; downloadArchive("fixture.zip", "AAEC//4=");', context);
    assert.equal(received[0], 'fixture.zip'); assert.deepEqual(Buffer.from(received[1]), Buffer.from([0, 1, 2, 255, 254]));
    assert.equal(received[2], 'application/zip');
  });
  await test('preview invalidates on check revision even when TSV bytes are unchanged', async () => {
    const check = { assetId: 'snapshot-asset', entryId: 'snapshot-check', endpoint: method.endpoint,
      methodVersion: 'v1', authContext: 'fixture', requestRevision: 'r1', status: 'not-tested',
      executed: false, evidenceIds: [], asset: 'demo.invalid', check: 'snapshot check' };
    saveChecks(store, 'snapshot-only', [check]);
    const preview = await dispatch({}, store, 'delivery.bundle', { sessionId: 'snapshot-only', preview: true });
    saveChecks(store, 'snapshot-only', [{ ...check, reason: 'same rendered TSV, different revision' }]);
    await assert.rejects(dispatch({}, store, 'delivery.bundle',
      { sessionId: 'snapshot-only', expectedSnapshot: preview.snapshot }), /内容已变化/);
  });
} finally { for (const dispose of disposers.reverse()) await dispose();  store.close(); fs.rmSync(home, { recursive: true, force: true }); }
process.exitCode = failed ? 1 : 0;
