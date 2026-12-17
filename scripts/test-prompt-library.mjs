import './test-home-isolation.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js';
import { builtinTemplates, promptFields, validateTemplate, searchTemplates, renderTemplate, missingRequired, importTemplates, PROMPT_TEMPLATE_ID_RE } from '../plugins/dsh-redteam-results/lib/prompt-templates.js';
import { listUserTemplates, searchUserTemplates, readUserTemplate, upsertUserTemplate, upsertUserTemplateWithDraftSync, archiveUserTemplate, deleteUserTemplate,
  saveAsTemplate, importUserTemplates, exportUserTemplates, readDraft, listDrafts, saveDraft } from '../plugins/dsh-redteam-results/lib/prompt-store.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-prompt-library-'));
process.env.DSH_HOME = home;
const store = openStore(path.join(home, 'redteam-results/results.db'));
const memoryStores = [];
const freshStore = () => { const opened = openStore(':memory:'); memoryStores.push(opened); return opened; };
let failed = 0;
const test = (name, work) => { try { work(); console.log('ok   ' + name); } catch (error) { failed++; console.log('FAIL ' + name + ': ' + (error.stack || error.message)); } };
try {
  test('the built-in catalog preserves legacy IDs, adds scene templates, and keeps fields bounded', () => {
    const list = builtinTemplates();
    assert.equal(list.length, 62, 'preserve existing templates and include concrete discovery workflows');
    assert.equal(list.filter(t => t.id === 'U01').length, 1);
    for (const t of list) validateTemplate(t, { builtin: true });
    // required must stay 0–2 so the editor only asks for the key fields.
    for (const t of list) assert((t.required || []).length <= 2, t.id + ' must keep at most 2 required fields');
    assert.equal(promptFields().version.default, '未知，先根据实际材料核对');
    assert.equal(promptFields().materials.label, '要分析的请求或文件');
    assert.equal(list.some(t => t.id === 'F06'), false, 'retired knowledge update template must be absent');
    const p01 = list.find(t => t.id === 'P01');
    assert(p01, 'document test template must exist');
    assert.deepEqual(p01.required, ['materials']);
    assert.match(p01.text, /先读全要求/);
    const n01 = list.find(t => t.id === 'N01');
    assert.equal(n01.title, '检查指定漏洞或 EXP');
    assert.match(n01.text, /公告和 PoC 的实际代码/);
    assert(promptFields().cve.label.includes('链接'));
    const a06 = list.find(t => t.id === 'A06');
    assert.doesNotMatch(a06.text, /知识片段|知识来源|知识更新额度/);
  });
  test('synonym and keyword search covers the plan examples and returns stable ids', () => {
    assert.deepEqual(searchTemplates('SQL').map(t => t.id), ['S04', 'Z06']);
    assert(searchTemplates('越权').some(t => t.id === 'Z03'), '越权 must reach an access-control template');
    assert(searchTemplates('IDOR').some(t => t.id === 'Z03'), 'IDOR must reach an access-control template');
    assert(searchTemplates('OpenAPI').some(t => t.id === 'A05'), 'OpenAPI must reach the API template');
    assert(searchTemplates('Nday').some(t => t.id === 'N01'), 'Nday must reach the Nday template');
    assert(searchTemplates('继续').some(t => t.id === 'F03'), '继续 must reach the resume template');
    assert(searchTemplates('EXP').some(t => t.id === 'N01'), 'EXP must reach the direct vulnerability template');
    assert(searchTemplates('文档').some(t => t.id === 'P01'), '文档 must reach the document test template');
    assert.equal(searchTemplates('知识').some(t => ['F06', 'A06'].includes(t.id)), false, 'retired knowledge search must not resurface old guidance');
    assert.equal(searchTemplates('').length, 62);
  });
  test('common entries stay short while search reaches specialist discovery examples', () => {
    const source=fs.readFileSync(new URL('../plugins/dsh-redteam-results/lib/client.js',import.meta.url),'utf8');
    const fn=source.slice(source.indexOf('function promptVisibleRows('),source.indexOf('function ChatPromptEditor('));
    const box={};runInNewContext(fn,box);const rows=builtinTemplates({scene:'free'});
    const visible=box.promptVisibleRows(rows,'common','',[]);
    assert(visible.length<rows.length&&visible.some(t=>t.id==='R08'));
    assert.equal(box.promptVisibleRows(rows,'common','零结果',[]).some(t=>t.id==='R13'),false,
      '常用加搜索不能绕过常用/收藏范围');
    assert.equal(box.promptVisibleRows(rows,'common','证书',[]).some(t=>t.id==='R10'),false);
    assert(box.promptVisibleRows(rows,'common','零结果',['R13']).some(t=>t.id==='R13'),
      '收藏后的模板在常用加搜索中仍可命中');
    assert(box.promptVisibleRows(rows,'common','',['R13'])[0].id==='R13');
    assert(!builtinTemplates({scene:'competition'}).some(t=>t.id==='R08'));
    assert.match(rows.find(t=>t.id==='R08').text,/别把所有被动查询都锁在现有域名里/);
    assert.match(rows.find(t=>t.id==='R14').text,/第三方托管/);
  });
  test('render substitutes provided values, falls back to defaults, and reports missing required fields', () => {
    const s01 = builtinTemplates().find(t => t.id === 'S01');
    assert.deepEqual(missingRequired(s01, {}), ['目标地址']);
    assert.deepEqual(missingRequired(s01, { target: 'https://x.test' }), []);
    const rendered = renderTemplate(s01, { target: 'https://x.test' });
    assert(rendered.text.includes('https://x.test'));
    assert(rendered.text.includes('我在本次任务中说明的范围'), 'unfilled optional field uses its default phrase');
    assert(!rendered.text.includes('{{'), 'no placeholder may survive rendering');
    assert.equal(rendered.fields.target, 'input');
    assert.equal(rendered.fields.scope, 'default');
  });
  test('import validates schema, rejects bad rows with a reason, and re-imports duplicate ids as new copies', () => {
    const list = builtinTemplates();
    const result = importTemplates({ templates: [list[0], list[1], { id: 'BAD ID', title: '', text: '' }, { id: 'X1', title: 'x', text: '引用未定义 {{nope}}' }] }, new Set(['S01']));
    assert.equal(result.accepted.length, 2);
    assert.equal(result.rejected.length, 2);
    assert(result.accepted[0].id !== 'S01', 'a duplicate id is imported as a new copy');
    assert(result.rejected.every(r => typeof r.reason === 'string' && r.reason.length));
  });
  test('user templates are independent of task mode, paginate at 30, and CAS on revision', () => {
    const created = upsertUserTemplate(store, { id: 'mine-1', title: '我的模板', text: '请检查 {{target}}。', required: ['target'], optional: [] });
    assert.equal(created.revision, 1); assert.equal(created.builtin, false);
    const page = listUserTemplates(store, {});
    assert.equal(page.total, 1); assert.equal(page.templates[0].id, 'mine-1'); assert.equal(page.limit, 30);
    const updated = upsertUserTemplate(store, { id: 'mine-1', title: '我的模板', text: '请检查 {{target}} 与 {{focus}}。', required: ['target'], optional: ['focus'], expectedRevision: 1 });
    assert.equal(updated.revision, 2);
    assert.throws(() => upsertUserTemplate(store, { id: 'mine-1', title: 'x', text: '请检查 {{target}}。', required: ['target'], optional: [], expectedRevision: 1 }), /其他窗口/);
    const copy = saveAsTemplate(store, { title: '副本', text: '请检查 {{target}}。', required: ['target'], optional: [] });
    assert(copy.id && copy.id !== 'mine-1');
    assert.equal(deleteUserTemplate(store, 'mine-1', 2).deleted, true);
    assert.equal(listUserTemplates(store, {}).total, 1);
  });
  test('archiving a user template hides it from the library while old references remain readable', () => {
    const created = upsertUserTemplate(store, { id: 'archived-1', title: '归档模板', text: '检查 {{target}}。', required: ['target'], optional: [] });
    assert.equal(created.revision, 1);
    const archived = archiveUserTemplate(store, created.id, 1);
    assert.equal(archived.archived, true);
    assert.equal(listUserTemplates(store, {}).templates.some(row => row.id === created.id), false);
    assert.equal(readUserTemplate(store, created.id).title, '归档模板');
    assert.equal(readUserTemplate(store, created.id).archived, true);
    assert.throws(() => archiveUserTemplate(store, created.id, 1), /其他窗口/);
  });
  test('session drafts keep one slot per template and preserve both versions on a revision conflict', () => {
    const first = saveDraft(store, 'sess', { templateId: 'S01', mode: 'regular', editMode: 'fields', fields: { target: 'https://a.test' }, text: 'A' });
    assert.equal(first.revision, 1);
    assert.equal(readDraft(store, 'sess', 'S01').text, 'A');
    const other = saveDraft(store, 'sess', { templateId: 'F03', mode: 'regular', text: 'B' });
    assert.equal(other.revision, 1);
    assert.equal(listDrafts(store, 'sess').length, 2, 'each template keeps its own draft slot');
    const conflict = saveDraft(store, 'sess', { templateId: 'S01', expectedRevision: 0, text: 'local-A2' });
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.server.text, 'A'); assert.equal(conflict.local.text, 'local-A2');
    const resolved = saveDraft(store, 'sess', { templateId: 'S01', expectedRevision: 1, text: 'A2' });
    assert.equal(resolved.revision, 2);
    assert.equal(readDraft(store, 'sess', 'S01').text, 'A2');
  });
  test('import commits atomically, reads back committed records, and survives close/reopen', () => {
    const dbPath = path.join(home, 'prompt-import-reopen.db');
    let reopened = openStore(dbPath);
    const one = { id: 'reopen-1', title: '重开核对', group: '自定义', text: '保留中文、换行\n第二行与标点。',
      required: [], optional: [], scene: ['free'], keywords: ['核对'] };
    const result = importUserTemplates(reopened, { schemaVersion: 1, templates: [one] }, { operationId: 'reopen-op' });
    assert.equal(result.savedCount, 1);
    assert.equal(result.verified, true);
    assert.deepEqual(result.savedIds, ['reopen-1']);
    assert.equal(listUserTemplates(reopened).total, 1);
    reopened.close();
    reopened = openStore(dbPath);
    const restored = readUserTemplate(reopened, 'reopen-1');
    assert.equal(restored.text, one.text);
    assert.equal(restored.revision, 1);
    reopened.close();
  });
  test('import separates validated rows from rejected rows without echoing sensitive text', () => {
    const local = freshStore();
    const doc = { templates: [
      { id: 'valid-a', title: '第一条', text: '合法正文 A' },
      { id: 'valid-b', title: '第二条', text: '合法正文 B' },
      { id: 'BAD ID', title: '敏感标题-不能回显', text: 'SENSITIVE-MEETING-MARKER' },
    ] };
    const result = importUserTemplates(local, doc, { operationId: 'mixed-op' });
    assert.equal(result.savedCount, 2);
    assert.equal(result.validatedCount, 2);
    assert.equal(result.rejected.length, 1);
    assert.deepEqual(result.rejected[0].index, 2);
    assert.match(result.rejected[0].reason, /ID/);
    assert(!JSON.stringify(result.rejected).includes('敏感标题') && !JSON.stringify(result.rejected).includes('SENSITIVE'));
    assert.deepEqual(listUserTemplates(local).templates.map(row => row.id).sort(), ['valid-a', 'valid-b']);
  });
  test('an import write failure rolls back every row and receipt; retry with the same operation commits once', () => {
    const local = freshStore();
    upsertUserTemplate(local, { id: 'origin-keep', title: '原有记录', text: '原始正文', required: [], optional: [] });
    const before = local.db.prepare('SELECT id,revision,archived,record,updated_at FROM prompt_user_templates WHERE id=?').get('origin-keep');
    local.db.exec(`CREATE TRIGGER prompt_import_fault BEFORE INSERT ON prompt_user_templates
      WHEN json_extract(NEW.record,'$.title')='second-valid'
      BEGIN SELECT RAISE(ABORT,'forced import failure'); END`);
    const doc = { templates: [
      { id: 'first-valid', title: 'first-valid', text: '第一份' },
      { id: 'second-valid', title: 'second-valid', text: '第二份' },
    ] };
    assert.throws(() => importUserTemplates(local, doc, { operationId: 'retry-op' }), /forced import failure/);
    assert.equal(listUserTemplates(local).total, 1);
    assert.equal(local.db.prepare('SELECT count(*) AS n FROM prompt_import_receipts').get().n, 0);
    assert.deepEqual(local.db.prepare('SELECT id,revision,archived,record,updated_at FROM prompt_user_templates WHERE id=?').get('origin-keep'), before);
    local.db.exec('DROP TRIGGER prompt_import_fault');
    const retried = importUserTemplates(local, doc, { operationId: 'retry-op' });
    assert.equal(retried.savedCount, 2);
    assert.equal(listUserTemplates(local).total, 3);
    assert.equal(local.db.prepare('SELECT count(*) AS n FROM prompt_import_receipts').get().n, 1);
  });
  test('operation ids make lost-response retries idempotent while explicit new imports create copies', () => {
    const local = freshStore();
    const doc = { templates: [{ id: 'idem-1', title: '幂等一', text: '同一份文件' }] };
    const first = importUserTemplates(local, doc, { operationId: 'lost-response' });
    const replay = importUserTemplates(local, doc, { operationId: 'lost-response' });
    assert.equal(replay.replayed, true);
    assert.equal(replay.savedCount, 1);
    assert.deepEqual(replay.savedIds, first.savedIds);
    assert.equal(listUserTemplates(local).total, 1);
    assert.throws(() => importUserTemplates(local, { templates: [{ id: 'other', title: '换文件', text: '不同' }] },
      { operationId: 'lost-response' }), error => error.code === 'prompt-import-operation-mismatch');
    assert.equal(listUserTemplates(local).total, 1);
    const newIntent = importUserTemplates(local, doc, { operationId: 'new-user-intent' });
    assert.equal(newIntent.savedCount, 1);
    assert.notDeepEqual(newIntent.savedIds, first.savedIds);
    assert.equal(listUserTemplates(local).total, 2);
  });
  test('duplicate ids resolve against active, archived, beyond-page, builtin, long and same-batch ids', () => {
    const local = freshStore();
    upsertUserTemplate(local, { id: 'dup', title: '同名原记录', text: '原记录正文', required: [], optional: [] });
    for (let index = 0; index < 35; index += 1) {
      upsertUserTemplate(local, { id: 'page-' + String(index).padStart(2, '0'), title: '分页原记录' + index,
        text: '正文 ' + index, required: [], optional: [] });
    }
    upsertUserTemplate(local, { id: 'archived-dup', title: '归档原记录', text: '归档正文', required: [], optional: [] });
    archiveUserTemplate(local, 'archived-dup', 1);
    const fullLong = 'L'.repeat(64);
    upsertUserTemplate(local, { id: fullLong, title: '长标识原记录', text: '长标识正文', required: [], optional: [] });
    const firstPage = new Set(listUserTemplates(local, { limit: 30 }).templates.map(row => row.id));
    const beyondPage = listUserTemplates(local, { limit: 200 }).templates.find(row => !firstPage.has(row.id)).id;
    saveDraft(local, 'draft-session', { templateId: 'dup', text: '旧标识关联草稿' });
    saveDraft(local, 'draft-session', { templateId: 'archived-dup', text: '归档旧引用草稿' });
    const existingBefore = new Map(listUserTemplates(local, { limit: 200, includeArchived: true }).templates
      .map(row => [row.id, JSON.stringify([row.revision, row.archived, row.text, row.title])]));
    const rows = [
      { id: 'dup', title: '导入副本一', text: '新正文一' },
      { id: beyondPage, title: '导入副本二', text: '新正文二' },
      { id: 'archived-dup', title: '导入副本三', text: '新正文三' },
      { id: 'S01', title: '导入副本四', text: '新正文四' },
      { id: 'same-batch', title: '同批重复一', text: '同批正文一' },
      { id: 'same-batch', title: '同批重复二', text: '同批正文二' },
      { id: fullLong, title: '长标识副本', text: '长标识新正文' },
      { id: 'M'.repeat(64), title: '同批长标识一', text: '长正文一' },
      { id: 'M'.repeat(64), title: '同批长标识二', text: '长正文二' },
    ];
    const beforeIds = new Set(existingBefore.keys());
    const result = importUserTemplates(local, { templates: rows }, {
      operationId: 'collision-op', scene: 'cases',
    });
    assert.equal(result.savedCount, rows.length);
    assert.equal(result.uniqueIds, rows.length);
    assert.equal(new Set(result.savedIds).size, rows.length);
    assert.equal(result.savedMatchSceneCount, rows.length);
    for (const id of result.savedIds) {
      assert(PROMPT_TEMPLATE_ID_RE.test(id), 'generated id must stay legal: ' + id);
      assert(id.length <= 64, 'generated id exceeds 64 chars: ' + id.length);
      assert(!beforeIds.has(id), 'generated id must not overwrite an existing record: ' + id);
    }
    assert.equal(readUserTemplate(local, 'S01'), null, 'a builtin id is never copied into user records');
    for (const [id, snapshot] of existingBefore) {
      const now = readUserTemplate(local, id);
      assert.equal(JSON.stringify([now.revision, now.archived, now.text, now.title]), snapshot,
        'existing record must remain unchanged: ' + id);
    }
    assert.equal(readDraft(local, 'draft-session', 'dup').text, '旧标识关联草稿');
    assert.equal(readDraft(local, 'draft-session', 'archived-dup').text, '归档旧引用草稿');
    assert.equal(readDraft(local, 'draft-session', result.savedIds[0]), null);
    const importedByText = new Map(rows.map(row => [row.text, row]));
    for (const id of result.savedIds) {
      const stored = readUserTemplate(local, id);
      const expected = importedByText.get(stored.text);
      assert(expected, 'imported copy content must match one source row');
      assert.equal(stored.title, expected.title);
      assert.equal(stored.revision, 1);
      assert.equal(stored.archived, false);
    }
  });
  test('export covers every size boundary and round-trips only unarchived personal records', () => {
    for (const size of [0, 1, 29, 30, 31, 60, 61, 200, 201]) {
      const local = freshStore();
      for (let index = 0; index < size; index += 1) {
        upsertUserTemplate(local, {
          id: 'export-' + String(index).padStart(3, '0'), title: index === 0 ? '同名模板' : '同名模板',
          group: '自定义', text: '第 ' + index + ' 条：中文、换行\n标点！仅限内部会议记录',
          required: [], optional: [], scene: index % 2 ? ['cases'] : ['free'], keywords: ['导出' + index],
        });
      }
      const exported = exportUserTemplates(local);
      assert.equal(exported.document.schemaVersion, 1);
      assert.equal(exported.expectedCount, size);
      assert.equal(exported.exportedCount, size);
      assert.equal(exported.document.templates.length, size);
      assert.equal(exported.uniqueIds, size);
      assert.equal(new Set(exported.document.templates.map(row => row.id)).size, size);
      for (const template of exported.document.templates) {
        assert.deepEqual(Object.keys(template).sort(),
          ['group', 'id', 'keywords', 'optional', 'required', 'scene', 'text', 'title']);
      }
    }
    const source = freshStore();
    const archived = upsertUserTemplate(source, { id: 'archive-export', title: '不导出', text: '归档正文', required: [], optional: [] });
    archiveUserTemplate(source, archived.id, archived.revision);
    const complex = {
      id: 'complex-export-1', title: '完整往返：订单接口', group: '业务核对',
      text: '第一行 {{target}}\n第二行 {{focus}}，保留“引号”、逗号和换行。\n仅限内部会议记录 {{materials}}',
      required: ['target'], optional: ['focus', 'materials'], scene: ['free', 'cases'], keywords: ['中文', '多行'],
    };
    upsertUserTemplate(source, complex);
    const exported = exportUserTemplates(source);
    assert.equal(exported.exportedCount, 1);
    assert.equal(exported.document.templates[0].text, complex.text);
    const destination = freshStore();
    importUserTemplates(destination, exported.document, { operationId: 'roundtrip-op' });
    const restored = readUserTemplate(destination, complex.id);
    assert.ok(restored);
    for (const key of ['id', 'title', 'group', 'text', 'required', 'optional', 'scene', 'keywords']) {
      assert.deepEqual(restored[key], complex[key], 'round-trip field mismatch: ' + key);
    }
    assert.equal(restored.revision, 1);
    assert.equal(readUserTemplate(destination, archived.id), null);
  });
  test('export rejects corrupt rows or read failures instead of returning a partial document', () => {
    const local = freshStore();
    upsertUserTemplate(local, { id: 'good-export', title: '正常', text: '正常正文', required: [], optional: [] });
    local.db.prepare('INSERT INTO prompt_user_templates(id,revision,archived,record,updated_at) VALUES(?,?,0,?,?)')
      .run('corrupt-export', 1, '{"id":"different-id","title":"x","text":"x"}', '2026-01-01T00:00:00.000Z');
    assert.throws(() => exportUserTemplates(local), /标识不一致/);
    local.db.prepare('DELETE FROM prompt_user_templates WHERE id=?').run('corrupt-export');
    const originalPrepare = local.db.prepare.bind(local.db);
    local.db.prepare = sql => {
      if (String(sql).includes('ORDER BY updated_at DESC, id ASC')) throw new Error('simulated read failure');
      return originalPrepare(sql);
    };
    assert.throws(() => exportUserTemplates(local), /simulated read failure/);
    local.db.prepare = originalPrepare;
  });
  test('export keeps one snapshot when another connection writes during the read', () => {
    const dbPath = path.join(home, 'prompt-export-snapshot.db');
    const writer = openStore(dbPath);
    const reader = openStore(dbPath);
    try {
      for (let index = 0; index < 30; index += 1) {
        upsertUserTemplate(writer, { id: 'snap-' + String(index).padStart(2, '0'), title: '快照' + index,
          text: '快照正文 ' + index, required: [], optional: [] });
      }
      const originalPrepare = reader.db.prepare.bind(reader.db);
      let injected = false;
      reader.db.prepare = sql => {
        const statement = originalPrepare(sql);
        if (!injected && String(sql).includes('ORDER BY updated_at DESC, id ASC')) {
          injected = true;
          upsertUserTemplate(writer, { id: 'during-export', title: '导出期间新增', text: '不应混入本次快照',
            required: [], optional: [] });
        }
        return statement;
      };
      const exported = exportUserTemplates(reader);
      reader.db.prepare = originalPrepare;
      assert.equal(injected, true, 'simulated concurrent write must occur between count and row reads');
      assert.equal(exported.expectedCount, 30);
      assert.equal(exported.exportedCount, 30);
      assert.equal(exported.document.templates.length, 30);
      assert.equal(exported.document.templates.some(row => row.id === 'during-export'), false,
        'a consistent snapshot must not mix in a later commit');
      assert.equal(listUserTemplates(reader, { limit: 200 }).total, 31,
        'the next read sees the committed concurrent record');
    } finally {
      writer.close();
      reader.close();
    }
  });
  test('list filters scene and full-library query before keyset pagination', () => {
    const local = freshStore();
    for (let index = 0; index < 31; index += 1) {
      upsertUserTemplate(local, {
        id: 'other-' + String(index).padStart(2, '0'), title: '其他场景' + index, text: '其他 {{target}}。',
        required: ['target'], optional: [], scene: ['free'],
      });
    }
    for (let index = 0; index < 31; index += 1) {
      upsertUserTemplate(local, {
        id: 'cases-' + String(index).padStart(2, '0'), title: '案例模板' + index, text: '案例 {{materials}}。',
        required: ['materials'], optional: [], scene: ['cases'],
      });
    }
    local.db.exec("UPDATE prompt_user_templates SET updated_at='2026-12-16T12:00:00.000Z' WHERE id LIKE 'other-%'");
    local.db.exec("UPDATE prompt_user_templates SET updated_at='2026-12-16T11:00:00.000Z' WHERE id LIKE 'cases-%'");
    const first = listUserTemplates(local, { scene: 'cases', scope: 'mine', limit: 30 });
    assert.equal(first.libraryTotal, 62);
    assert.equal(first.total, 31);
    assert.equal(first.templates.length, 30);
    assert.equal(first.remaining, 1);
    assert.ok(first.nextCursor);
    assert(first.templates.every(row => row.scene.includes('cases')));
    const second = listUserTemplates(local, { scene: 'cases', scope: 'mine', limit: 30, cursor: first.nextCursor });
    assert.equal(second.templates.length, 1);
    assert.equal(second.remaining, 0);
    assert.equal(second.nextCursor, null);
    assert.equal(new Set([...first.templates, ...second.templates].map(row => row.id)).size, 31);
    assert.throws(() => listUserTemplates(local, { scene: 'free', limit: 30, cursor: first.nextCursor }), /不一致/);
  });
  test('keyset pagination remains stable with identical times, deletion and writes between pages', () => {
    const local = freshStore();
    for (let index = 0; index < 62; index += 1) {
      upsertUserTemplate(local, {
        id: 'stable-' + String(index).padStart(2, '0'), title: '稳定分页' + index,
        text: '稳定 {{target}}。', required: ['target'], optional: [],
      });
    }
    local.db.exec("UPDATE prompt_user_templates SET updated_at='2026-12-16T12:00:00.000Z'");
    const page1 = listUserTemplates(local, { limit: 30 });
    assert.deepEqual(page1.templates.map(row => row.id).slice(0, 2), ['stable-00', 'stable-01']);
    const boundary = page1.templates[page1.templates.length - 1].id;
    deleteUserTemplate(local, boundary, 1);
    upsertUserTemplate(local, { id: 'stable-59', title: '更新后移动', text: '移动 {{target}}。', required: ['target'], optional: [], expectedRevision: 1 });
    const page2 = listUserTemplates(local, { limit: 30, cursor: page1.nextCursor });
    assert.equal(page2.templates[0].id, 'stable-30', 'deleted cursor record must not skip or repeat the next page');
    const combined = [...page1.templates.filter(row => row.id !== boundary), ...page2.templates].map(row => row.id);
    assert.equal(new Set(combined).size, combined.length, 'moved records must not create duplicate ids on append');
    assert.equal(combined.includes('stable-59'), false, 'a row moved above the cursor is not duplicated later');
  });
  test('common favorites and full-library search reach records beyond page one', () => {
    const local = freshStore();
    for (let index = 0; index < 35; index += 1) {
      upsertUserTemplate(local, {
        id: 'fav-' + String(index).padStart(2, '0'), title: index === 34 ? '远页唯一检索词' : '普通模板' + index,
        text: '正文 {{target}}。', required: ['target'], optional: [],
      });
    }
    const favorite = 'fav-34';
    const common = listUserTemplates(local, { scope: 'common', favoriteIds: [favorite], query: '', limit: 30 });
    assert.deepEqual(common.templates.map(row => row.id), [favorite]);
    assert.equal(common.total, 1);
    assert.equal(common.libraryTotal, 35);
    const search = listUserTemplates(local, { scope: 'all', query: '远页唯一检索词', limit: 30 });
    assert.deepEqual(search.templates.map(row => row.id), [favorite]);
    const fullSearch = searchUserTemplates(local, { scope: 'all', query: '远页唯一检索词' });
    assert.equal(fullSearch.templates.length, 1);
    const commonMiss = listUserTemplates(local, { scope: 'common', favoriteIds: [favorite], query: '普通模板0' });
    assert.equal(commonMiss.total, 0);
    assert.equal(commonMiss.libraryTotal, 35);
  });
  test('draft save is atomic, write-id retries do not bump revision, and conflicts keep both versions', () => {
    const local = freshStore();
    const first = saveDraft(local, 'atomic-sess', { templateId: 'D1', expectedRevision: 0, writeId: 'w-1',
      mode: 'regular', editMode: 'fields', fields: { target: 'a' }, text: 'A' });
    assert.equal(first.revision, 1);
    assert.equal(first.lastWriteId, 'w-1');
    const replay = saveDraft(local, 'atomic-sess', { templateId: 'D1', expectedRevision: 0, writeId: 'w-1',
      mode: 'regular', editMode: 'fields', fields: { target: 'a' }, text: 'A' });
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, 1);
    assert.equal(readDraft(local, 'atomic-sess', 'D1').revision, 1);
    assert.throws(() => saveDraft(local, 'atomic-sess', { templateId: 'D1', expectedRevision: 1, writeId: 'w-1',
      text: 'changed within same write id' }), /不同内容/);
    const second = saveDraft(local, 'atomic-sess', { templateId: 'D1', expectedRevision: 1, writeId: 'w-2',
      text: 'A2' });
    assert.equal(second.revision, 2);
    const conflict = saveDraft(local, 'atomic-sess', { templateId: 'D1', expectedRevision: 1, writeId: 'w-old',
      text: 'local stale' });
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.server.text, 'A2');
    assert.equal(conflict.local.text, 'local stale');
    assert.equal(readDraft(local, 'atomic-sess', 'D1').text, 'A2');
    const missingBase = saveDraft(local, 'atomic-sess', { templateId: 'missing-d', expectedRevision: 2, text: 'x' });
    assert.equal(missingBase.conflict, true);
    assert.equal(missingBase.server, null);
    assert.equal(readDraft(local, 'atomic-sess', 'missing-d'), null);
  });
  test('draft source revisions version updates, sync atomically with template saves, and roll back together', () => {
    const local = freshStore();
    upsertUserTemplate(local, { id: 'sync-record', title: '同步记录', group: '原分组', text: '正式一', required: [], optional: [] });
    const firstDraft = saveDraft(local, 'sync-sess', { templateId: 'sync-record', expectedRevision: 0, baseTemplateRevision: 1,
      text: '草稿一', mode: 'regular', editMode: 'manual', fields: {}, nameDraft: '保留另存名' });
    assert.equal(firstDraft.baseTemplateRevision, 1);
    const synced = upsertUserTemplateWithDraftSync(local, {
      id: 'sync-record', title: '同步记录', group: '原分组', text: '正式二', required: [], optional: [], expectedRevision: 1,
      draftSync: { sessionId: 'sync-sess', templateId: 'sync-record', expectedRevision: 1, expectedBaseTemplateRevision: 1,
        writeId: 'fs-sync-1', mode: 'regular', editMode: 'manual', fields: {}, text: '正式二', nameDraft: '保留另存名', titleDraft: '' },
    });
    assert.equal(synced.template.revision, 2);
    assert.equal(synced.draftSync.state, 'synced');
    const afterSync = readDraft(local, 'sync-sess', 'sync-record');
    assert.equal(afterSync.revision, 2);
    assert.equal(afterSync.text, '正式二');
    assert.equal(afterSync.nameDraft, '保留另存名', 'sync must preserve independent save-as input');
    assert.equal(afterSync.baseTemplateRevision, 2, 'draft must record the formal revision it belongs to');

    saveDraft(local, 'sync-sess', { templateId: 'sync-record', expectedRevision: afterSync.revision, baseTemplateRevision: 2,
      text: '草稿三', mode: 'regular', editMode: 'manual', fields: {} });
    local.db.exec(`CREATE TRIGGER reject_sync_update BEFORE UPDATE ON prompt_drafts
      WHEN NEW.template_id='sync-record' BEGIN SELECT RAISE(ABORT,'forced sync failure'); END;`);
    assert.throws(() => upsertUserTemplateWithDraftSync(local, {
      id: 'sync-record', title: '同步记录', group: '原分组', text: '正式三', required: [], optional: [], expectedRevision: 2,
      draftSync: { sessionId: 'sync-sess', templateId: 'sync-record', expectedRevision: 3, expectedBaseTemplateRevision: 2,
        writeId: 'fs-sync-2', mode: 'regular', editMode: 'manual', fields: {}, text: '正式三', nameDraft: '', titleDraft: '' },
    }), /forced sync failure/);
    assert.equal(readUserTemplate(local, 'sync-record').revision, 2, 'failed draft sync rolls back the formal update');
    assert.equal(readUserTemplate(local, 'sync-record').text, '正式二');
    assert.equal(readDraft(local, 'sync-sess', 'sync-record').revision, 3, 'failed transaction leaves the prior draft untouched');
    local.db.exec('DROP TRIGGER reject_sync_update');

    const missingDraft = freshStore();
    upsertUserTemplate(missingDraft, { id: 'sync-insert', title: '无草稿同步', text: '正式一', required: [], optional: [] });
    const inserted = upsertUserTemplateWithDraftSync(missingDraft, {
      id: 'sync-insert', title: '无草稿同步', text: '正式二', required: [], optional: [], expectedRevision: 1,
      draftSync: { sessionId: 'insert-sess', templateId: 'sync-insert', expectedRevision: 0, expectedBaseTemplateRevision: 1,
        writeId: 'fs-insert', mode: 'regular', editMode: 'manual', fields: {}, text: '正式二', nameDraft: '', titleDraft: '' },
    });
    assert.equal(inserted.template.revision, 2);
    assert.equal(inserted.draftSync.state, 'synced');
    const insertedDraft = readDraft(missingDraft, 'insert-sess', 'sync-insert');
    assert.equal(insertedDraft.revision, 1);
    assert.equal(insertedDraft.baseTemplateRevision, 2);
    assert.equal(insertedDraft.text, '正式二');
  });
  test('draft sync never overwrites another window or a versionless legacy draft', () => {
    const local = freshStore();
    upsertUserTemplate(local, { id: 'sync-conflict', title: '同步冲突', text: '正式一', required: [], optional: [] });
    const first = saveDraft(local, 'sync-conflict-sess', { templateId: 'sync-conflict', expectedRevision: 0, baseTemplateRevision: 1,
      text: '本窗口草稿', mode: 'regular', editMode: 'manual', fields: {} });
    saveDraft(local, 'sync-conflict-sess', { templateId: 'sync-conflict', expectedRevision: first.revision, baseTemplateRevision: 1,
      text: '另一窗口草稿', mode: 'regular', editMode: 'manual', fields: {} });
    const conflicted = upsertUserTemplateWithDraftSync(local, {
      id: 'sync-conflict', title: '同步冲突', text: '本地正式快照', required: [], optional: [], expectedRevision: 1,
      draftSync: { sessionId: 'sync-conflict-sess', templateId: 'sync-conflict', expectedRevision: 1, expectedBaseTemplateRevision: 1,
        writeId: 'fs-conflict', mode: 'regular', editMode: 'manual', fields: {}, text: '本地正式快照', nameDraft: '', titleDraft: '' },
    });
    assert.equal(conflicted.template.revision, 2);
    assert.equal(conflicted.template.text, '本地正式快照');
    assert.equal(conflicted.draftSync.state, 'conflict');
    assert.equal(readDraft(local, 'sync-conflict-sess', 'sync-conflict').text, '另一窗口草稿', 'other window draft stays intact');
    assert.equal(readDraft(local, 'sync-conflict-sess', 'sync-conflict').revision, 2);

    const legacy = freshStore();
    upsertUserTemplate(legacy, { id: 'sync-legacy', title: '旧草稿', text: '正式一', required: [], optional: [] });
    saveDraft(legacy, 'legacy-sess', { templateId: 'sync-legacy', expectedRevision: 0, text: '无来源旧稿', mode: 'regular', editMode: 'manual', fields: {} });
    const legacyResult = upsertUserTemplateWithDraftSync(legacy, {
      id: 'sync-legacy', title: '旧草稿', text: '正式二', required: [], optional: [], expectedRevision: 1,
      draftSync: { sessionId: 'legacy-sess', templateId: 'sync-legacy', expectedRevision: 1, expectedBaseTemplateRevision: 1,
        writeId: 'fs-legacy', mode: 'regular', editMode: 'manual', fields: {}, text: '正式二', nameDraft: '', titleDraft: '' },
    });
    assert.equal(legacyResult.draftSync.state, 'conflict');
    const preserved = readDraft(legacy, 'legacy-sess', 'sync-legacy');
    assert.equal(preserved.text, '无来源旧稿', 'legacy draft without source revision must not be overwritten');
    assert.equal(preserved.baseTemplateRevision, undefined);
  });
  test('previous draft snapshots persist, replay idempotently, and enforce bounds', () => {
    const local = freshStore();
    const previous = {
      text: '第一稿\n\n保留空行和尾部空格   ',
      editMode: 'manual',
      fields: { target: 'https://fixture.test/private' },
      nameDraft: '另存旧名',
      titleDraft: '标题旧稿',
    };
    const firstInput = {
      templateId: 'undo-record', expectedRevision: 0, writeId: 'undo-write-1',
      baseTemplateRevision: 2, mode: 'regular', editMode: 'manual',
      fields: { target: 'https://fixture.test/private' }, text: '生成稿',
      nameDraft: '另存旧名', titleDraft: '标题旧稿', previousDraft: previous,
    };
    const saved = saveDraft(local, 'undo-session', firstInput);
    assert.equal(saved.revision, 1);
    const stored = readDraft(local, 'undo-session', 'undo-record');
    assert.deepEqual(stored.previousDraft, previous);
    const replayed = saveDraft(local, 'undo-session', firstInput);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.revision, 1);
    assert.deepEqual(readDraft(local, 'undo-session', 'undo-record').previousDraft, previous);
    assert.throws(() => saveDraft(local, 'undo-session', {
      templateId: 'undo-record', expectedRevision: 1, writeId: 'undo-bad',
      mode: 'regular', editMode: 'manual', fields: {}, text: '新稿',
      previousDraft: { text: 'x'.repeat(16001) },
    }), /上一稿正文超过草稿上限/);
    assert.throws(() => saveDraft(local, 'undo-session', {
      templateId: 'undo-record', expectedRevision: 1, writeId: 'undo-bad-type',
      mode: 'regular', editMode: 'manual', fields: {}, text: '新稿', previousDraft: '坏格式',
    }), /上一稿格式无效/);
    assert.equal(readDraft(local, 'undo-session', 'undo-record').text, '生成稿');
    const cleared = saveDraft(local, 'undo-session', {
      templateId: 'undo-record', expectedRevision: 1, writeId: 'undo-write-2',
      baseTemplateRevision: 2, mode: 'regular', editMode: 'manual',
      fields: {}, text: '生成稿二',
    });
    assert.equal(cleared.revision, 2);
    assert.equal('previousDraft' in readDraft(local, 'undo-session', 'undo-record'), false);
  });
} finally {
  for (const item of memoryStores) { try { item.close(); } catch { /* already closed */ } }
  store.close();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(`${failed ? failed + ' failed' : 'all passed'}`); if (failed) process.exitCode = 1;
