// 提示词模板库的持久层：用户模板、原子导入/导出、按会话草稿（CAS）与稳定分页。
//
// 边界：
//   · 用户模板不绑定执行方向，不设 30 条总数上限；30 只是默认每页加载数量。
//   · 导入成功数只来自事务提交后的回读；失败整批回滚，回执不含正文。
//   · 导出只含未归档个人记录及恢复字段，在同一读取快照内完成核对。
//   · 草稿按 (会话, 模板) 保存，revision 不匹配时保留双方版本，不按时间覆盖。
import { createHash, randomUUID } from 'node:crypto';
import {
  builtinTemplates, importTemplates, searchTemplates, validateTemplate,
  PROMPT_TEMPLATE_ID_RE,
} from './prompt-templates.js';

export const PROMPT_LIBRARY_SCHEMA = `
CREATE TABLE IF NOT EXISTS prompt_user_templates (
 id TEXT PRIMARY KEY, revision INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0, record TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS prompt_drafts (
 session_id TEXT NOT NULL, template_id TEXT NOT NULL, revision INTEGER NOT NULL,
 record TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(session_id, template_id));
CREATE TABLE IF NOT EXISTS prompt_import_receipts (
 operation_id TEXT PRIMARY KEY, input_digest TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL);
`;

const PAGE = 30;
const bounded = (value, label, max) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(label + '格式错误');
  return value;
};
const sha256 = value => createHash('sha256').update(String(value)).digest('hex');

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item === undefined ? null : item)).join(',') + ']';
  return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort()
    .map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

function transaction(store, work, begin = 'BEGIN IMMEDIATE') {
  const own = !store.db.isTransaction;
  if (own) store.db.exec(begin);
  try {
    const result = work();
    if (own) store.db.exec('COMMIT');
    return result;
  } catch (error) {
    if (own) {
      try { store.db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    }
    throw error;
  }
}

function parseRecord(raw, label = '个人模板记录') {
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error(label + '损坏，无法完整读取'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(label + '损坏，无法完整读取');
  }
  return parsed;
}

function templateFields(record) {
  return {
    id: record.id,
    title: record.title,
    group: record.group,
    text: record.text,
    required: [...(record.required || [])],
    optional: [...(record.optional || [])],
    scene: [...(record.scene || [])],
    keywords: [...(record.keywords || [])],
  };
}

function storedUserId(row) {
  const parsed = parseRecord(row.record);
  if (String(parsed.id || '') !== String(row.id || '')) {
    throw new Error('个人模板记录损坏，无法完整读取');
  }
  return templateFields(validateTemplate({ ...parsed, id: row.id }));
}

function rowView(row) {
  const record = parseRecord(row.record);
  return {
    ...record,
    revision: row.revision,
    archived: Number(row.archived) === 1,
    updatedAt: row.updated_at,
    builtin: false,
    readOnly: false,
  };
}

function row(store, id) {
  const found = store.db.prepare('SELECT id,revision,archived,record,updated_at FROM prompt_user_templates WHERE id=?').get(id);
  return found ? rowView(found) : null;
}

function conflictError(server) {
  return Object.assign(new Error('其他窗口已修改该模板，请刷新后重试'), {
    code: 'prompt-template-conflict',
    details: { server },
  });
}

function reservedIds(store) {
  const ids = new Set(builtinTemplates().map(template => template.id));
  const rows = store.db.prepare('SELECT id FROM prompt_user_templates').all();
  for (const item of rows) ids.add(item.id);
  return ids;
}

function allocatePromptId(base, reserved, seed = '') {
  const normalized = PROMPT_TEMPLATE_ID_RE.test(String(base || '')) ? String(base) : 'template-copy';
  if (!reserved.has(normalized)) {
    reserved.add(normalized);
    return normalized;
  }
  for (let attempt = 1; attempt < 1000000; attempt += 1) {
    const suffix = '-' + sha256([seed || 'prompt', normalized, attempt].join('\0')).slice(0, 10);
    const candidate = normalized.slice(0, Math.max(1, 64 - suffix.length)) + suffix;
    if (PROMPT_TEMPLATE_ID_RE.test(candidate) && !reserved.has(candidate)) {
      reserved.add(candidate);
      return candidate;
    }
  }
  throw new Error('无法生成不冲突的模板 ID');
}

function sceneMatches(template, scene) {
  if (!scene) return true;
  const scenes = Array.isArray(template.scene) && template.scene.length ? template.scene : ['all'];
  return scenes.includes('all') || scenes.includes(scene);
}

function encodeCursor(rowItem, digest) {
  return Buffer.from(JSON.stringify({ v: 1, at: rowItem.updatedAt, id: rowItem.id, digest }), 'utf8').toString('base64url');
}

function decodeCursor(cursor, expectedDigest) {
  if (typeof cursor !== 'string' || !cursor || cursor.length > 2048) throw new Error('分页位置无效，请重新加载');
  let value;
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')); }
  catch { throw new Error('分页位置无效，请重新加载'); }
  if (!value || value.v !== 1 || typeof value.at !== 'string' || !value.at
    || typeof value.id !== 'string' || !value.id || value.digest !== expectedDigest) {
    throw new Error('分页位置与当前筛选不一致，请重新加载');
  }
  return value;
}

function listOptions(options = {}) {
  const offset = options.offset === undefined ? 0 : options.offset;
  const limit = options.limit === undefined ? PAGE : options.limit;
  if (!Number.isInteger(offset) || offset < 0) throw new Error('offset 无效');
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('limit 无效');
  const includeArchived = options.includeArchived === true;
  const scene = options.scene === undefined || options.scene === null ? '' : String(options.scene).trim();
  if (scene.length > 64) throw new Error('场景筛选无效');
  const query = options.query === undefined || options.query === null ? '' : String(options.query).trim();
  if (query.length > 500) throw new Error('搜索词过长');
  const rawScope = options.scope === undefined || options.scope === null ? '' : String(options.scope);
  const scope = ['common', 'mine', 'all'].includes(rawScope) ? rawScope : '';
  if (rawScope && !scope) throw new Error('列表范围无效');
  const rawFavorites = options.favoriteIds === undefined || options.favoriteIds === null ? [] : options.favoriteIds;
  if (!Array.isArray(rawFavorites) || rawFavorites.length > 5000) throw new Error('收藏筛选无效');
  const favoriteIds = [...new Set(rawFavorites.map(id => {
    if (typeof id !== 'string' || !id || id.length > 128) throw new Error('收藏筛选无效');
    return id;
  }))];
  const cursor = options.cursor === undefined || options.cursor === null ? '' : options.cursor;
  if (cursor && typeof cursor !== 'string') throw new Error('分页位置无效，请重新加载');
  const digest = sha256(canonicalJson({
    includeArchived, scene, query, scope, favoriteIds: [...favoriteIds].sort(),
  }));
  return { offset, limit, includeArchived, scene, query, scope, favoriteIds, cursor, digest };
}

function readUserRows(store, includeArchived) {
  const where = includeArchived ? '' : ' WHERE archived=0';
  return store.db.prepare(`SELECT id,revision,archived,record,updated_at FROM prompt_user_templates${where} ORDER BY updated_at DESC, id ASC`)
    .all()
    .map(r => rowView(r));
}

function filterUserRows(rows, options) {
  const favorites = new Set(options.favoriteIds);
  let visible = rows;
  if (options.scene) visible = visible.filter(template => sceneMatches(template, options.scene));
  if (options.scope === 'common') {
    visible = visible.filter(template => favorites.has(template.id) || template.common === true);
  }
  if (options.query) visible = searchTemplates(options.query, visible);
  return visible;
}

/** 分页列出用户模板；过滤先于分页，cursor 是明确且稳定的下一页位置。 */
export function listUserTemplates(store, options = {}) {
  const settings = listOptions(options);
  const rows = readUserRows(store, settings.includeArchived);
  const visible = filterUserRows(rows, settings);
  const libraryTotal = rows.length;
  const total = visible.length;
  let startIndex = settings.offset;
  if (settings.cursor) {
    const position = decodeCursor(settings.cursor, settings.digest);
    const found = visible.findIndex(item => item.updatedAt < position.at
      || (item.updatedAt === position.at && item.id > position.id));
    startIndex = found >= 0 ? found : visible.length;
  }
  startIndex = Math.max(0, Math.min(startIndex, visible.length));
  const templates = visible.slice(startIndex, startIndex + settings.limit);
  const nextIndex = startIndex + templates.length;
  const remaining = Math.max(0, visible.length - nextIndex);
  const nextCursor = remaining > 0 && templates.length ? encodeCursor(templates[templates.length - 1], settings.digest) : null;
  return {
    total,
    libraryTotal,
    offset: startIndex,
    limit: settings.limit,
    returned: templates.length,
    more: remaining,
    remaining,
    hasMore: remaining > 0,
    nextCursor,
    scene: settings.scene,
    query: settings.query,
    scope: settings.scope,
    templates,
  };
}

/** 搜索覆盖完整可见范围（不是首屏 30 条），供旧 search 动作使用。 */
export function searchUserTemplates(store, options = {}) {
  const settings = listOptions({ ...options, limit: 30 });
  const rows = readUserRows(store, settings.includeArchived);
  const visible = filterUserRows(rows, settings);
  return { total: visible.length, libraryTotal: rows.length, templates: visible };
}

export function readUserTemplate(store, id) {
  return row(store, id);
}

/** 新建或更新用户模板。同名允许并存；按 ID + expectedRevision 做原子 CAS。 */
function applyTemplateUpsert(store, clean, expected) {
  const current = row(store, clean.id);
  if (current) {
    if (!Number.isInteger(expected) || expected !== current.revision) throw conflictError(current);
    const revision = current.revision + 1;
    const updatedAt = new Date().toISOString();
    const info = store.db.prepare(
      'UPDATE prompt_user_templates SET revision=?,record=?,updated_at=? WHERE id=? AND revision=?',
    ).run(revision, JSON.stringify(clean), updatedAt, clean.id, current.revision);
    if (Number(info.changes) !== 1) throw conflictError(row(store, clean.id) || current);
    const verified = row(store, clean.id);
    if (!verified || verified.revision !== revision) throw new Error('保存后回读核对失败，请刷新后重试');
    return verified;
  }
  if (builtinTemplates().some(template => template.id === clean.id)) {
    throw new Error('模板 ID 与内置模板冲突，请使用其他 ID');
  }
  const revision = 1;
  const updatedAt = new Date().toISOString();
  store.db.prepare('INSERT INTO prompt_user_templates(id,revision,archived,record,updated_at) VALUES(?,?,0,?,?)')
    .run(clean.id, revision, JSON.stringify(clean), updatedAt);
  const verified = row(store, clean.id);
  if (!verified || verified.revision !== revision) throw new Error('保存后回读核对失败，请刷新后重试');
  return verified;
}

export function upsertUserTemplate(store, input) {
  const validated = validateTemplate(input);
  const clean = templateFields(validated);
  return transaction(store, () => applyTemplateUpsert(store, clean, input.expectedRevision));
}

function draftContentComparable(draft) {
  const comparable = {
    mode: String(draft.mode ?? 'regular'),
    editMode: draft.editMode === 'manual' ? 'manual' : 'fields',
    fields: draft.fields && typeof draft.fields === 'object' && !Array.isArray(draft.fields) ? draft.fields : {},
    text: typeof draft.text === 'string' ? draft.text : '',
  };
  if (typeof draft.nameDraft === 'string') comparable.nameDraft = draft.nameDraft;
  if (typeof draft.titleDraft === 'string') comparable.titleDraft = draft.titleDraft;
  return canonicalJson(comparable);
}

function normalizeDraftSync(input, templateId) {
  const sync = input?.draftSync;
  if (sync === undefined || sync === null) return null;
  if (!sync || typeof sync !== 'object' || Array.isArray(sync)) throw new Error('草稿同步参数无效');
  if (String(sync.templateId ?? '') !== templateId) throw new Error('草稿同步的模板标识不一致');
  const sessionId = bounded(String(sync.sessionId ?? ''), '会话 ID', 256);
  if (!Number.isSafeInteger(sync.expectedRevision) || sync.expectedRevision < 0) throw new Error('草稿同步修订号无效');
  if (!Number.isSafeInteger(sync.expectedBaseTemplateRevision) || sync.expectedBaseTemplateRevision < 0) {
    throw new Error('草稿来源版本无效');
  }
  const writeId = typeof sync.writeId === 'string' && sync.writeId.trim()
    ? bounded(sync.writeId.trim(), '草稿同步写入编号', 128) : '';
  const incoming = draftFields({
    ...sync,
    baseTemplateRevision: sync.expectedBaseTemplateRevision,
    lastWriteId: writeId || undefined,
  }, templateId);
  return {
    sessionId,
    expectedRevision: sync.expectedRevision,
    expectedBaseTemplateRevision: sync.expectedBaseTemplateRevision,
    writeId,
    incoming,
  };
}

function syncDraftAfterTemplateSave(store, templateId, newTemplateRevision, spec) {
  const current = readDraft(store, spec.sessionId, templateId);
  const incoming = { ...spec.incoming, baseTemplateRevision: newTemplateRevision };
  const incomingComparable = draftContentComparable(incoming);
  const sameContent = current ? draftContentComparable(current) === incomingComparable : false;
  const compatible = current
    ? sameContent || (current.revision === spec.expectedRevision
      && current.baseTemplateRevision === spec.expectedBaseTemplateRevision)
    : spec.expectedRevision === 0;
  if (!compatible) {
    return {
      state: 'conflict',
      server: current,
      local: { ...incoming, revision: spec.expectedRevision },
    };
  }
  if (current && spec.writeId && current.lastWriteId === spec.writeId
    && sameContent && current.baseTemplateRevision === newTemplateRevision) {
    return { state: 'synced', draft: current, replayed: true };
  }
  const revision = current ? current.revision + 1 : 1;
  const updatedAt = new Date().toISOString();
  if (current) {
    const info = store.db.prepare(
      'UPDATE prompt_drafts SET revision=?,record=?,updated_at=? WHERE session_id=? AND template_id=? AND revision=?',
    ).run(revision, JSON.stringify(incoming), updatedAt, spec.sessionId, templateId, current.revision);
    if (Number(info.changes) !== 1) throw new Error('草稿同步失败，正文与草稿已撤销本次保存');
  } else {
    store.db.prepare(
      'INSERT INTO prompt_drafts(session_id,template_id,revision,record,updated_at) VALUES(?,?,?,?,?)',
    ).run(spec.sessionId, templateId, revision, JSON.stringify(incoming), updatedAt);
  }
  const verified = readDraft(store, spec.sessionId, templateId);
  if (!verified || verified.revision !== revision
    || verified.baseTemplateRevision !== newTemplateRevision
    || draftContentComparable(verified) !== incomingComparable) {
    throw new Error('草稿同步后回读核对失败，正文与草稿已撤销本次保存');
  }
  return { state: 'synced', draft: verified };
}

/**
 * 保存正式个人模板，并在同一事务内按两个修订号同步当前会话的草稿。
 * 草稿被其他窗口更新时不覆盖原稿；事务内任一步失败都会回滚正式记录。
 */
export function upsertUserTemplateWithDraftSync(store, input) {
  const validated = validateTemplate(input);
  const clean = templateFields(validated);
  const syncSpec = normalizeDraftSync(input, clean.id);
  return transaction(store, () => {
    const current = row(store, clean.id);
    const verified = applyTemplateUpsert(store, clean, input.expectedRevision);
    if (syncSpec) {
      const currentRevision = current ? current.revision : 0;
      if (syncSpec.expectedBaseTemplateRevision !== currentRevision) {
        throw new Error('草稿来源版本与已保存内容不一致，请刷新后重试');
      }
    }
    const draftSync = syncSpec ? syncDraftAfterTemplateSave(store, clean.id, verified.revision, syncSpec) : null;
    return { template: verified, draftSync };
  });
}

export function archiveUserTemplate(store, id, expectedRevision) {
  return transaction(store, () => {
    const current = row(store, id);
    if (!current) throw new Error('模板不存在');
    if (!Number.isInteger(expectedRevision) || expectedRevision !== current.revision) throw conflictError(current);
    const revision = current.revision + 1;
    const info = store.db.prepare(
      'UPDATE prompt_user_templates SET revision=?,archived=1,updated_at=? WHERE id=? AND revision=?',
    ).run(revision, new Date().toISOString(), id, current.revision);
    if (Number(info.changes) !== 1) throw conflictError(row(store, id) || current);
    return { id, archived: true, revision };
  });
}

export function deleteUserTemplate(store, id, expectedRevision) {
  return transaction(store, () => {
    const current = row(store, id);
    if (!current) throw new Error('模板不存在');
    if (!Number.isInteger(expectedRevision) || expectedRevision !== current.revision) throw conflictError(current);
    const info = store.db.prepare('DELETE FROM prompt_user_templates WHERE id=? AND revision=?').run(id, current.revision);
    if (Number(info.changes) !== 1) throw conflictError(row(store, id) || current);
    return { id, deleted: true };
  });
}

/** 另存为新的用户模板：始终创建新 ID，不改动原模板、归档状态或旧引用。 */
export function saveAsTemplate(store, source, requestedId) {
  const seed = source && typeof source.id === 'string' && PROMPT_TEMPLATE_ID_RE.test(source.id) ? source.id : 'copy';
  const temporaryId = PROMPT_TEMPLATE_ID_RE.test(String(requestedId || '')) ? String(requestedId)
    : PROMPT_TEMPLATE_ID_RE.test(seed) ? seed : 'copy';
  const validated = validateTemplate({ ...source, id: temporaryId });
  return transaction(store, () => {
    const reserved = reservedIds(store);
    const base = PROMPT_TEMPLATE_ID_RE.test(String(requestedId || '')) ? String(requestedId) : temporaryId;
    const nextId = allocatePromptId(base, reserved, randomUUID());
    const clean = templateFields(validateTemplate({ ...validated, id: nextId }));
    const updatedAt = new Date().toISOString();
    store.db.prepare('INSERT INTO prompt_user_templates(id,revision,archived,record,updated_at) VALUES(?,?,0,?,?)')
      .run(nextId, 1, JSON.stringify(clean), updatedAt);
    const verified = row(store, nextId);
    if (!verified || verified.revision !== 1) throw new Error('另存后回读核对失败，请刷新后重试');
    return verified;
  });
}

/**
 * 原子导入：纯校验先报告拒绝行；合法行在单个事务中分配全库不冲突 ID、写入并回读。
 * operationId 是幂等键：同一用户意图重试返回同一已提交结果，同键换文件明确拒绝。
 */
export function importUserTemplates(store, doc, { operationId, scene = '' } = {}) {
  const validated = importTemplates(doc);
  const cleanOperationId = operationId === undefined || operationId === null || operationId === ''
    ? randomUUID() : bounded(String(operationId), '导入操作编号', 128);
  const digest = sha256(canonicalJson(doc));
  const normalizedScene = scene ? String(scene).trim().slice(0, 64) : '';
  return transaction(store, () => {
    const receipt = store.db.prepare(
      'SELECT input_digest,result FROM prompt_import_receipts WHERE operation_id=?',
    ).get(cleanOperationId);
    if (receipt) {
      if (receipt.input_digest !== digest) {
        throw Object.assign(new Error('该导入操作编号已用于另一份文件，请重新选择文件导入'), {
          code: 'prompt-import-operation-mismatch',
        });
      }
      const stored = parseRecord(receipt.result, '导入回执');
      return { ...stored, operationId: cleanOperationId, replayed: true };
    }

    const reserved = reservedIds(store);
    const savedIds = [];
    const inserted = [];
    const baseTime = Date.now();
    const insert = store.db.prepare(
      'INSERT INTO prompt_user_templates(id,revision,archived,record,updated_at) VALUES(?,1,0,?,?)',
    );
    for (const item of validated.accepted) {
      const baseId = item.originalId || item.id;
      const newId = allocatePromptId(baseId, reserved, cleanOperationId);
      const canonical = templateFields(validateTemplate({ ...item, id: newId }));
      const updatedAt = new Date(baseTime - inserted.length).toISOString();
      insert.run(newId, JSON.stringify(canonical), updatedAt);
      savedIds.push(newId);
      inserted.push({ id: newId, canonical, updatedAt });
    }
    if (savedIds.length !== validated.accepted.length || new Set(savedIds).size !== savedIds.length) {
      throw new Error('本批保存后核对失败，已撤销本批写入');
    }
    const select = store.db.prepare('SELECT id,revision,archived,record,updated_at FROM prompt_user_templates WHERE id=?');
    for (const item of inserted) {
      const stored = select.get(item.id);
      if (!stored || Number(stored.revision) !== 1 || Number(stored.archived) !== 0) {
        throw new Error('本批保存后回读核对失败，已撤销本批写入');
      }
      const readBack = storedUserId(stored);
      if (canonicalJson(readBack) !== canonicalJson(item.canonical)) {
        throw new Error('本批保存后回读内容不一致，已撤销本批写入');
      }
    }
    const result = {
      savedCount: savedIds.length,
      savedIds,
      validatedCount: validated.accepted.length,
      rejected: validated.rejected,
      uniqueIds: new Set(savedIds).size,
      savedMatchSceneCount: normalizedScene
        ? inserted.filter(item => sceneMatches(item.canonical, normalizedScene)).length
        : savedIds.length,
      verified: true,
      operationId: cleanOperationId,
      replayed: false,
    };
    store.db.prepare(
      'INSERT INTO prompt_import_receipts(operation_id,input_digest,result,created_at) VALUES(?,?,?,?)',
    ).run(cleanOperationId, digest, JSON.stringify(result), new Date().toISOString());
    return result;
  });
}

/** 完整导出未归档个人记录；同一读取快照内核对条数、唯一 ID 与恢复字段。 */
export function exportUserTemplates(store) {
  return transaction(store, () => {
    const expectedCount = Number(store.db.prepare(
      'SELECT count(*) AS n FROM prompt_user_templates WHERE archived=0',
    ).get().n);
    const rows = store.db.prepare(
      'SELECT id,revision,archived,record,updated_at FROM prompt_user_templates WHERE archived=0 ORDER BY updated_at DESC, id ASC',
    ).all();
    if (rows.length !== expectedCount) throw new Error('导出核对失败：记录数不一致，未生成文件');
    const templates = [];
    const ids = new Set();
    for (const stored of rows) {
      if (Number(stored.archived) !== 0) throw new Error('导出核对失败：归档状态不一致，未生成文件');
      let parsed;
      try { parsed = parseRecord(stored.record); }
      catch { throw new Error('个人模板记录损坏，无法生成完整导出文件'); }
      if (String(parsed.id || '') !== String(stored.id || '')) {
        throw new Error('个人模板记录标识不一致，无法生成完整导出文件');
      }
      let canonical;
      try { canonical = templateFields(validateTemplate({ ...parsed, id: stored.id })); }
      catch { throw new Error('个人模板记录校验失败，无法生成完整导出文件'); }
      if (ids.has(canonical.id)) throw new Error('导出核对失败：存在重复记录标识，未生成文件');
      ids.add(canonical.id);
      templates.push(canonical);
    }
    if (templates.length !== expectedCount || ids.size !== templates.length) {
      throw new Error('导出核对失败：条数或唯一标识不一致，未生成文件');
    }
    return {
      document: { schemaVersion: 1, templates },
      expectedCount,
      exportedCount: templates.length,
      uniqueIds: ids.size,
      verified: true,
    };
  }, 'BEGIN');
}

export function readDraft(store, sessionId, templateId) {
  const found = store.db.prepare('SELECT revision,record,updated_at FROM prompt_drafts WHERE session_id=? AND template_id=?').get(sessionId, templateId);
  return found ? { ...parseRecord(found.record, '草稿记录'), revision: found.revision, updatedAt: found.updated_at } : null;
}

export function listDrafts(store, sessionId) {
  // 按更新时间排：revision 是每个模板各自的计数器，跨模板比大小没有意义。
  return store.db.prepare(
    'SELECT template_id,revision,record,updated_at FROM prompt_drafts WHERE session_id=? ORDER BY updated_at DESC, template_id ASC',
  ).all(sessionId).map(found => ({
    ...parseRecord(found.record, '草稿记录'),
    templateId: found.template_id,
    revision: found.revision,
    updatedAt: found.updated_at,
  }));
}

function draftFieldMap(raw) {
  const fields = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of Object.keys(raw).slice(0, 128)) {
      if (!/^[A-Za-z0-9_]{1,64}$/.test(key)) continue;
      const value = raw[key];
      fields[key] = (value === null || value === undefined ? '' : String(value)).slice(0, 16000);
    }
  }
  return fields;
}

function previousDraftSnapshot(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('上一稿格式无效');
  const text = typeof value.text === 'string' ? value.text : '';
  if (Buffer.byteLength(text) > 16000) throw new Error('上一稿正文超过草稿上限');
  const snapshot = {
    text,
    editMode: value.editMode === 'manual' ? 'manual' : 'fields',
    fields: draftFieldMap(value.fields),
  };
  if (typeof value.nameDraft === 'string') snapshot.nameDraft = value.nameDraft.slice(0, 120);
  if (typeof value.titleDraft === 'string') snapshot.titleDraft = value.titleDraft.slice(0, 120);
  return snapshot;
}

function draftFields(input, templateId) {
  const text = typeof input.text === 'string' ? input.text : '';
  if (Buffer.byteLength(text) > 16000) throw new Error('草稿正文超过上限');
  const fields = draftFieldMap(input.fields);
  const record = {
    templateId,
    mode: String(input.mode ?? 'regular').slice(0, 40),
    editMode: input.editMode === 'manual' ? 'manual' : 'fields',
    fields,
    text,
    scrollTop: Number.isFinite(input.scrollTop) ? Math.max(0, input.scrollTop) : 0,
  };
  if (typeof input.nameDraft === 'string') record.nameDraft = input.nameDraft.slice(0, 120);
  if (typeof input.titleDraft === 'string') record.titleDraft = input.titleDraft.slice(0, 120);
  if (Number.isSafeInteger(input.baseTemplateRevision) && input.baseTemplateRevision >= 0) {
    record.baseTemplateRevision = input.baseTemplateRevision;
  }
  const previous = previousDraftSnapshot(input.previousDraft);
  if (previous) record.previousDraft = previous;
  if (input.lastWriteId) record.lastWriteId = String(input.lastWriteId).slice(0, 128);
  return record;
}

/**
 * 保存草稿。expectedRevision 不匹配时保留双方版本；writeId 让响应丢失后的
 * 同一次重试复用已提交结果，不重复增加 revision。
 */
export function saveDraft(store, sessionId, input) {
  const cleanSessionId = bounded(String(sessionId ?? ''), '会话 ID', 256);
  const templateId = bounded(String(input?.templateId ?? ''), '模板 ID', 100);
  const writeId = typeof input?.writeId === 'string' && input.writeId.trim()
    ? bounded(input.writeId.trim(), '草稿写入编号', 128) : '';
  const incoming = draftFields({ ...input, lastWriteId: writeId || undefined }, templateId);
  return transaction(store, () => {
    const current = readDraft(store, cleanSessionId, templateId);
    if (current && writeId && current.lastWriteId === writeId) {
      const currentComparable = { ...current };
      delete currentComparable.revision;
      delete currentComparable.updatedAt;
      delete currentComparable.lastWriteId;
      const incomingComparable = { ...incoming };
      delete incomingComparable.lastWriteId;
      if (canonicalJson(currentComparable) === canonicalJson(incomingComparable)) {
        return { ...current, replayed: true };
      }
      throw new Error('同一次草稿写入的编号已用于不同内容，请刷新后重试');
    }
    const expected = input?.expectedRevision;
    if (current && expected !== current.revision) {
      return { conflict: true, server: current, local: { ...incoming, revision: expected ?? 0 } };
    }
    if (!current && Number.isInteger(expected) && expected > 0) {
      return { conflict: true, server: null, local: { ...incoming, revision: expected } };
    }
    const revision = (current?.revision ?? 0) + 1;
    const updatedAt = new Date().toISOString();
    if (current) {
      const info = store.db.prepare(
        'UPDATE prompt_drafts SET revision=?,record=?,updated_at=? WHERE session_id=? AND template_id=? AND revision=?',
      ).run(revision, JSON.stringify(incoming), updatedAt, cleanSessionId, templateId, current.revision);
      if (Number(info.changes) !== 1) {
        const latest = readDraft(store, cleanSessionId, templateId);
        return { conflict: true, server: latest, local: { ...incoming, revision: expected ?? 0 } };
      }
    } else {
      store.db.prepare(
        'INSERT INTO prompt_drafts(session_id,template_id,revision,record,updated_at) VALUES(?,?,?,?,?)',
      ).run(cleanSessionId, templateId, revision, JSON.stringify(incoming), updatedAt);
    }
    const verified = readDraft(store, cleanSessionId, templateId);
    if (!verified || verified.revision !== revision) throw new Error('草稿保存后回读核对失败，请重试');
    return verified;
  });
}
