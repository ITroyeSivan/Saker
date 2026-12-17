import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readZipEntries } from './project-documents.js';
import {
  deleteKnowledgeEntry,
  findResumableKnowledgePackageBatch,
  getKnowledgePackageBatch,
  indexKnowledgeEntry,
  knowledgeDocumentEventState,
  knowledgeDocumentIdFor,
  knowledgeFindBatchImportEvent,
  knowledgeDocumentSnapshot,
  knowledgeEntryIdentity,
  knowledgeHome,
  knowledgeIndexStatus,
  listKnowledgeEntries,
  listKnowledgePackageBatches,
  listKnowledgePackageImports,
  listKnowledgeScopeRecords,
  listKnowledgeBatchItems,
  normalizeKnowledgeEntryText,
  reconcileKnowledgeConflicts,
  recordKnowledgePackageImport,
  saveKnowledgeBatchItem,
  saveKnowledgePackageBatch,
  knowledgeScopeHeads,
  withKnowledgeWriteTransaction,
} from './knowledge-index.js';
import { computeKnowledgeConflictState } from './knowledge-conflicts.js';
import {
  compareKnowledgeRecords,
  normalizeKnowledgeDate,
  normalizeKnowledgeRecord,
} from './knowledge-records.js';

const PUBLIC_PROJECT = '__public__';
const sha = value => createHash('sha256').update(value).digest('hex');
const nowIso = () => new Date().toISOString();
const text = value => String(value ?? '').trim();
const iso = value => normalizeKnowledgeDate(value);
const safeRelative = value => {
  const name = text(value).replace(/\\/g, '/');
  return !!name && !name.startsWith('/') && !/^[A-Za-z]:/.test(name)
    && !name.split('/').includes('..') && path.posix.normalize(name) === name;
};

export function knowledgeScopeIdentity(scope = 'public', projectKey = '') {
  if (scope === 'project') {
    const key = text(projectKey);
    if (!key) throw Object.assign(new Error('项目资料需要当前项目身份'), { code: 'project_required' });
    return { scope: key, projectKey: key, visibility: 'project', label: '项目资料' };
  }
  return { scope: 'public', projectKey: PUBLIC_PROJECT, visibility: 'global', label: '公共公告' };
}

function manifestOf(entries) {
  const raw = entries.get('manifest.json');
  if (!raw) throw Object.assign(new Error('资料包根目录缺少 manifest.json'), { code: 'manifest_missing' });
  let manifest;
  try { manifest = JSON.parse(raw.toString('utf8')); }
  catch { throw Object.assign(new Error('manifest.json 不是有效 JSON'), { code: 'manifest_invalid' }); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    throw Object.assign(new Error('manifest.json 必须是对象'), { code: 'manifest_invalid' });
  if (Number(manifest.formatVersion) !== 1)
    throw Object.assign(new Error('不支持的资料包格式版本：' + (manifest.formatVersion ?? '未记录')), { code: 'manifest_version' });
  const contents = manifest.contents || manifest.entries || manifest.items || manifest.announcements;
  if (!Array.isArray(contents) || !contents.length)
    throw Object.assign(new Error('资料包没有内容条目'), { code: 'manifest_empty' });
  if (contents.length > 500)
    throw Object.assign(new Error('资料包内容超过 500 条上限'), { code: 'manifest_limit' });
  return {
    ...manifest,
    publisher: text(manifest.publisher) || '未记录发布方',
    packageVersion: text(manifest.packageVersion || manifest.version) || '未记录包版本',
    generatedAt: iso(manifest.generatedAt),
    license: text(manifest.license) || '未记录许可',
    contents,
  };
}

function entryView(item, body) {
  const sourceId = text(item.sourceId || item.id);
  const identifier = text(item.identifier || item.advisoryId || item.cve || item.caseId || sourceId);
  const sourceLabel = text(item.sourceLabel || item.source || item.publisher) || '未记录来源';
  const sourceUrl = text(item.sourceUrl || item.url);
  const product = text(item.product);
  const version = text(item.version || item.versionRange);
  const conditions = text(item.conditions || item.configuration);
  const channel = text(item.channel || item.distribution || item.distributionChannel || item.ecosystem);
  const affectedScope = text(item.affectedScope || item.affected || item.affectedComponents);
  const fixedVersion = text(item.fixedVersion || item.fixed);
  let announcedAt = '';
  let announcedAtError = '';
  try {
    announcedAt = normalizeKnowledgeDate(item.publishedAt || item.sourceDate || item.date, { strict: true });
  } catch (error) {
    announcedAtError = String(error?.message || error);
  }
  const withdrawn = item.withdrawn === true || item.withdrawn === 'true';
  const declaredConflict = item.sourceConflict === true;
  const normalizedBody = normalizeKnowledgeEntryText(body);
  const declaredApplicability = text(item.applicability) === 'applicable' || text(item.applicability) === '适用' ? 'applicable'
      : text(item.applicability) === 'not-applicable' || text(item.applicability) === '不适用' ? 'not-applicable'
        : 'unknown';
  const announcement = {
    identifier, source: sourceLabel, sourceUrl,
    channel, distribution: channel,
    publishedAt: announcedAt, affectedScope, fixedVersion, conditions,
    withdrawn, declaredConflict, declaredApplicability, sourceConflict: declaredConflict,
    knownExploited: item.knownExploited === true,
    license: text(item.license),
  };
  const applicability = withdrawn ? 'not-applicable' : declaredConflict ? 'source-conflict' : declaredApplicability;
  return {
    sourceId, identifier, sourceLabel, product, version, conditions, channel, affectedScope, fixedVersion,
    sourceUrl, announcedAt, withdrawn, declaredConflict, declaredApplicability,
    announcedAtError,
    sourceConflict: applicability === 'source-conflict',
    announcement, applicability,
    title: text(item.title) || identifier || sourceId,
    sourceKind: text(item.kind || item.sourceKind) || 'announcement',
    body: normalizedBody,
    digest: sha(Buffer.from(normalizedBody, 'utf8')),
  };
}

function standardReasons(entry) {
  const reasons = [];
  if (!entry.sourceId) reasons.push('缺少来源 ID');
  if (!entry.title) reasons.push('缺少标题');
  if (!entry.body.trim()) reasons.push('正文为空');
  if (entry.announcedAtError) reasons.push(entry.announcedAtError);
  return reasons;
}

function allKnowledgeEntries(projectKey, options) {
  const rows = [];
  let offset = 0;
  for (let page = 0; page < 1000; page += 1) {
    const result = listKnowledgeEntries(projectKey, {
      visibility: options.visibility, limit: 100, offset,
      home: options.home, dbPath: options.dbPath, handle: options.handle,
    });
    rows.push(...result.rows);
    if (result.nextOffset === null || result.nextOffset === undefined) break;
    offset = Number(result.nextOffset);
  }
  return rows;
}

function declaredApplicabilityOf(value) {
  const announcement = value && value.announcement || {};
  const candidate = value?.declaredApplicability ?? announcement.declaredApplicability ?? value?.applicability;
  return ['applicable', 'not-applicable', 'unknown'].includes(candidate) ? candidate : 'unknown';
}

function conflictModel(value) {
  const announcement = value && value.announcement || {};
  return {
    sourceId: text(value?.sourceId),
    identifier: text(announcement.identifier || value?.identifier || value?.sourceId),
    product: text(value?.product),
    version: text(value?.version),
    conditions: text(announcement.conditions || value?.conditions),
    channel: text(announcement.channel || announcement.distribution || value?.channel),
    withdrawn: value?.withdrawn === true || announcement.withdrawn === true,
    declaredConflict: announcement.declaredConflict === true,
    declaredApplicability: declaredApplicabilityOf(value),
    applicability: declaredApplicabilityOf(value),
  };
}

const KNOWN_ITEM_KEYS = new Set([
  'path', 'relativePath', 'file', 'sha256', 'digest', 'body', 'text',
  'sourceId', 'id', 'identifier', 'advisoryId', 'cve', 'caseId', 'sourceLabel', 'source', 'publisher',
  'sourceUrl', 'url', 'product', 'version', 'versionRange', 'conditions', 'configuration',
  'channel', 'distribution', 'distributionChannel', 'ecosystem', 'affectedScope', 'affected',
  'affectedComponents', 'fixedVersion', 'fixed', 'publishedAt', 'sourceDate', 'date', 'withdrawn',
  'sourceConflict', 'applicability', 'knownExploited', 'license', 'title', 'kind', 'sourceKind',
]);
const KNOWN_MANIFEST_KEYS = new Set([
  'formatVersion', 'contents', 'entries', 'items', 'announcements', 'packageDigest',
  'publisher', 'packageVersion', 'version', 'generatedAt', 'license',
]);

function packageEntryMetadata(row, manifest, item) {
  const metadata = {
    sources: row.sourceLabel || manifest.publisher,
    license: item.license || manifest.license,
    packageDigest: manifest.packageDigest || '',
    packageVersion: manifest.packageVersion,
    publisher: manifest.publisher,
    withdrawn: row.withdrawn,
    announcement: {
      identifier: row.identifier || row.sourceId,
      source: row.sourceLabel || manifest.publisher,
      sourceUrl: row.sourceUrl || '',
      channel: row.channel || '',
      distribution: row.channel || '',
      publishedAt: row.announcedAt,
      affectedScope: item.affectedScope || item.affected || '',
      fixedVersion: item.fixedVersion || item.fixed || '',
      conditions: item.conditions || item.configuration || '',
      withdrawn: row.withdrawn,
      declaredApplicability: row.declaredApplicability || 'unknown',
      declaredConflict: row.declaredConflict === true || item.sourceConflict === true,
      sourceConflict: row.applicability === 'source-conflict',
      conflictNote: row.comparisonNote || '',
      knownExploited: item.knownExploited === true,
      license: item.license || manifest.license,
    },
  };
  const packageFields = {};
  const itemExtra = {};
  for (const key of Object.keys(item || {}).sort()) {
    if (KNOWN_ITEM_KEYS.has(key)) continue;
    if (item[key] !== undefined) itemExtra[key] = item[key];
  }
  if (Object.keys(itemExtra).length) packageFields.item = itemExtra;
  const manifestExtra = {};
  for (const key of Object.keys(manifest || {}).sort()) {
    if (KNOWN_MANIFEST_KEYS.has(key)) continue;
    if (manifest[key] !== undefined) manifestExtra[key] = manifest[key];
  }
  if (Object.keys(manifestExtra).length) packageFields.manifest = manifestExtra;
  if (Object.keys(packageFields).length) metadata.packageFields = packageFields;
  return metadata;
}

function previewKnowledgePackageWithManifest(buffer, options = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length)
    throw Object.assign(new Error('资料包为空'), { code: 'package_empty' });
  const scope = knowledgeScopeIdentity(options.scope, options.projectKey);
  const entries = readZipEntries(buffer);
  const manifest = manifestOf(entries);
  const packageDigest = sha(buffer);
  const seen = new Set();
  const current = allKnowledgeEntries(scope.projectKey, {
    visibility: scope.visibility, home: options.home, dbPath: options.dbPath, handle: options.handle,
  });
  const currentProjections = listKnowledgeScopeRecords(scope.projectKey, {
    visibility: scope.visibility, includeHidden: true,
    home: options.home, dbPath: options.dbPath, handle: options.handle,
  });
  const byProjection = new Map(currentProjections.map(row => [row.identity.sourceId, row]));
  const sourceCounts = new Map();
  for (const item of manifest.contents) {
    const id = text(item.sourceId || item.id);
    if (id) sourceCounts.set(id, (sourceCounts.get(id) || 0) + 1);
  }
  const staged = manifest.contents.map((item, index) => {
    const relative = text(item.path || item.relativePath || item.file);
    const providedDigest = text(item.sha256 || item.digest).toLowerCase();
    const rejected = [];
    let entry = null;
    if (!safeRelative(relative)) rejected.push('路径不安全或不是相对路径');
    const data = safeRelative(relative) ? entries.get(relative) : null;
    if (!data) rejected.push('资料包中找不到该路径');
    else {
      if (!/^[a-f0-9]{64}$/.test(providedDigest)) rejected.push('缺少 SHA256');
      else if (sha(data) !== providedDigest) rejected.push('SHA256 与正文不一致');
      entry = entryView(item, data.toString('utf8'));
      entry.announcement.license = entry.announcement.license || manifest.license;
      rejected.push(...standardReasons(entry));
      if (entry.sourceId && (sourceCounts.get(entry.sourceId) || 0) > 1) {
        rejected.push('来源 ID 重复（duplicate_source）');
      }
      if (!rejected.length) {
        try {
          normalizeKnowledgeRecord({
            projectKey: scope.projectKey,
            visibility: scope.visibility,
            sourceId: entry.sourceId,
            sourceKind: entry.sourceKind,
            sourceLabel: entry.sourceLabel,
            sourceUrl: entry.sourceUrl,
            title: entry.title,
            product: entry.product,
            version: entry.version,
            sourceDate: entry.announcedAt,
            status: 'ready',
            text: entry.body,
            applicability: entry.applicability,
            withdrawn: entry.withdrawn,
            metadata: packageEntryMetadata(entry, { ...manifest, packageDigest }, item),
          });
        } catch (error) {
          rejected.push(String(error?.message || error));
        }
      }
    }
    if (entry?.sourceId) seen.add(entry.sourceId);
    return { index: index + 1, relative, providedDigest, rejected, entry, item };
  });
  const candidateIds = new Set(staged.filter(row => row.entry && !row.rejected.length).map(row => row.entry.sourceId));
  const combined = [
    ...current.filter(row => !candidateIds.has(row.sourceId)).map(conflictModel),
    ...staged.filter(row => row.entry && !row.rejected.length).map(row => conflictModel(row.entry)),
  ];
  const conflictStates = computeKnowledgeConflictState(combined);
  const rows = staged.map(row => {
    const { index, relative, providedDigest, rejected, entry, item } = row;
    if (entry) {
      const state = conflictStates.get(entry.sourceId);
      entry.declaredApplicability = state?.declaredApplicability || declaredApplicabilityOf(entry);
      entry.applicability = state?.applicability || entry.applicability;
      entry.sourceConflict = entry.applicability === 'source-conflict';
      entry.conflictWith = state?.conflictWith || [];
      entry.comparisonNote = state?.note || '';
      entry.announcement.declaredApplicability = entry.declaredApplicability;
      entry.announcement.sourceConflict = entry.sourceConflict;
      entry.announcement.conflictNote = entry.comparisonNote;
      entry.announcement.declaredConflict = entry.declaredConflict === true;
    }
    const existingProjection = entry?.sourceId ? byProjection.get(entry.sourceId) : null;
    const existingHidden = existingProjection?.identity?.hidden === true;
    let action = 'rejected';
    let restoreDeleted = false;
    let changedFields = [];
    let legacyUnverified = false;
    let semanticHash = '';
    if (!rejected.length && entry) {
      const metadata = packageEntryMetadata(entry, { ...manifest, packageDigest }, item);
      let incoming = null;
      try {
        incoming = normalizeKnowledgeRecord({
          projectKey: scope.projectKey,
          visibility: scope.visibility,
          sourceId: entry.sourceId,
          sourceKind: entry.sourceKind,
          sourceLabel: entry.sourceLabel,
          sourceUrl: entry.sourceUrl,
          title: entry.title,
          product: entry.product,
          version: entry.version,
          sourceDate: entry.announcedAt,
          status: 'ready',
          text: entry.body,
          applicability: entry.declaredApplicability,
          declaredApplicability: entry.declaredApplicability,
          withdrawn: entry.withdrawn,
          declaredConflict: entry.declaredConflict === true,
          metadata,
          hidden: false,
        });
      } catch (error) {
        rejected.push(String(error?.message || error));
      }
      if (incoming) {
        semanticHash = incoming.semanticHash;
        if (!existingProjection) action = 'new';
        else if (existingHidden) {
          action = 'new';
          restoreDeleted = existingProjection.hiddenReason !== 'rollback';
          changedFields = compareKnowledgeRecords(existingProjection, incoming).changedFields;
          legacyUnverified = compareKnowledgeRecords(existingProjection, incoming).legacyUnverified;
        } else {
          const comparison = compareKnowledgeRecords(existingProjection, incoming);
          action = comparison.equivalent ? 'same' : 'update';
          changedFields = comparison.changedFields;
          legacyUnverified = comparison.legacyUnverified;
        }
      } else {
        action = 'rejected';
      }
    }
    if (rejected.length) action = 'rejected';
    return {
      index: index + 1, action, relative, sourceId: entry?.sourceId || '',
      identifier: entry?.identifier || '', title: entry?.title || '',
      sourceLabel: entry?.sourceLabel || '', product: entry?.product || '',
      version: entry?.version || '', announcedAt: entry?.announcedAt || '',
      applicability: entry?.applicability || 'unknown',
      declaredApplicability: entry?.declaredApplicability || 'unknown',
      sourceConflict: entry?.sourceConflict === true,
      conflictWith: entry?.conflictWith || [],
      comparisonNote: entry?.comparisonNote || '',
      channel: entry?.channel || '', conditions: entry?.conditions || '',
      withdrawn: entry?.withdrawn === true,
      restoreDeleted, changedFields, legacyUnverified,
      reasons: rejected, digest: entry?.digest || providedDigest, rawDigest: providedDigest,
      semanticHash, item, body: entry?.body || '',
    };
  });
  const counts = rows.reduce((out, row) => { out[row.action] += 1; return out; }, {
    new: 0, update: 0, same: 0, rejected: 0, restoreDeleted: 0,
  });
  counts.restoreDeleted = rows.filter(row => row.restoreDeleted).length;
  return {
    preview: {
      ok: true, packageDigest, scope: scope.scope, projectKey: scope.projectKey,
      targetKey: scope.scope,
      visibility: scope.visibility, indexRevision: knowledgeIndexStatus(scope.projectKey, {
        home: options.home, dbPath: options.dbPath, handle: options.handle,
      }).indexRevision,
      manifest: {
        formatVersion: 1, publisher: manifest.publisher, packageVersion: manifest.packageVersion,
        generatedAt: manifest.generatedAt, license: manifest.license,
      },
      counts, rows,
    },
    manifest: { ...manifest, packageDigest },
  };
}

export function previewKnowledgePackage(buffer, options = {}) {
  return previewKnowledgePackageWithManifest(buffer, options).preview;
}

function batchId() {
  return 'kpb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}
function writeBatchSnapshot(file, batchIdValue, snapshots) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.tmp-' + process.pid;
  fs.writeFileSync(temporary, JSON.stringify({ batchId: batchIdValue, snapshots }, null, 2), 'utf8');
  fs.renameSync(temporary, file);
}
function readBatchSnapshots(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(value?.snapshots) ? value.snapshots : [];
  } catch { return []; }
}
function stageSnapshotObject(home, body) {
  const normalized = normalizeKnowledgeEntryText(body);
  const digest = sha(Buffer.from(normalized, 'utf8'));
  const dir = path.join(home, 'objects');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, digest + '.txt');
  if (fs.existsSync(file)) {
    const existing = fs.readFileSync(file, 'utf8');
    if (sha(Buffer.from(existing, 'utf8')) !== digest) {
      throw Object.assign(new Error('资料快照对象摘要不一致'), { code: 'snapshot_corrupt', digest });
    }
    return { digest, path: file, created: false };
  }
  const temporary = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 7);
  fs.writeFileSync(temporary, normalized, 'utf8');
  fs.renameSync(temporary, file);
  if (sha(Buffer.from(fs.readFileSync(file, 'utf8'), 'utf8')) !== digest) {
    try { fs.unlinkSync(file); } catch { /* digest mismatch is reported below */ }
    throw Object.assign(new Error('资料快照写入校验失败'), { code: 'snapshot_corrupt', digest });
  }
  return { digest, path: file, created: true };
}
function snapshotPriorRecord(prior) {
  if (!prior) return {};
  const copy = { ...prior };
  delete copy.text;
  return copy;
}

function validateImportConfirmation(preview, options, effectiveRestoreDeleted = preview.counts?.restoreDeleted || 0) {
  const anyExpected = ['expectedTargetKey', 'expectedPackageDigest', 'expectedIndexRevision']
    .some(key => Object.prototype.hasOwnProperty.call(options, key) && options[key] !== undefined);
  if (effectiveRestoreDeleted > 0 && options.confirmRestoreDeleted !== true) {
    throw Object.assign(new Error('资料包将恢复已删除资料，请单独确认恢复'), {
      code: 'package_restore_confirmation_required', restoreDeleted: effectiveRestoreDeleted,
    });
  }
  if (options.requireConfirmation !== true && options.confirmPreview !== true && !anyExpected) return;
  if (typeof options.expectedTargetKey !== 'string' || !options.expectedTargetKey.trim()) {
    throw Object.assign(new Error('资料包预览缺少目标范围，请重新预览'), { code: 'package_target_required' });
  }
  if (typeof options.expectedPackageDigest !== 'string' || !options.expectedPackageDigest.trim()) {
    throw Object.assign(new Error('资料包预览缺少包摘要，请重新预览'), { code: 'package_digest_required' });
  }
  if (typeof preview.indexRevision === 'number') {
    if (typeof options.expectedIndexRevision !== 'number' || !Number.isSafeInteger(options.expectedIndexRevision)) {
      throw Object.assign(new Error('资料包预览缺少索引修订，请重新预览'), { code: 'index_revision_required' });
    }
  } else if (typeof options.expectedIndexRevision !== 'string' || !options.expectedIndexRevision.trim()) {
    throw Object.assign(new Error('资料包预览缺少索引修订，请重新预览'), { code: 'index_revision_required' });
  }
  if (options.expectedTargetKey !== preview.targetKey) {
    throw Object.assign(new Error('资料包预览属于其他范围，请重新预览'), { code: 'package_target_changed' });
  }
  if (options.expectedPackageDigest !== preview.packageDigest) {
    throw Object.assign(new Error('资料包摘要已变化，请重新预览'), { code: 'package_changed' });
  }
  if (options.expectedIndexRevision !== preview.indexRevision) {
    throw Object.assign(new Error('资料索引已更新，请重新预览'), { code: 'index_changed' });
  }
}

export function importKnowledgePackage(buffer, options = {}) {
  const storage = { home: options.home, dbPath: options.dbPath };
  const stagedFiles = [];
  const stagedObjects = [];
  let outcome;
  try {
    outcome = withKnowledgeWriteTransaction(storage, handle => {
      const scopeOptions = {
        ...storage, scope: options.scope, projectKey: options.projectKey, handle, inTransaction: true,
      };
      const packagePreview = previewKnowledgePackageWithManifest(buffer, scopeOptions);
      const preview = packagePreview.preview;
      const sourceManifest = packagePreview.manifest;
      const resumableAll = findResumableKnowledgePackageBatch(preview.projectKey, preview.packageDigest, {
        ...scopeOptions, visibility: preview.visibility,
      });
      if (resumableAll.length > 1) {
        throw Object.assign(new Error('同一资料包存在多个未完成批次，请先核对各自明细'),
          { code: 'ambiguous_resume', batchIds: resumableAll.map(item => item.batchId) });
      }
      let batch = resumableAll.length === 1 ? getKnowledgePackageBatch(resumableAll[0].batchId, scopeOptions) : null;
      const resumeCompleted = new Set(Array.isArray(batch?.record?.succeededSourceIds)
        ? batch.record.succeededSourceIds : []);
      const pendingRestore = preview.rows.filter(row => row.restoreDeleted && !resumeCompleted.has(row.sourceId)).length;
      validateImportConfirmation(preview, options, pendingRestore);
      if (preview.counts.rejected && options.acknowledgeRejected !== true)
        throw Object.assign(new Error('资料包有 ' + preview.counts.rejected + ' 条拒绝项；确认后只导入其余条目'),
          { code: 'rejected_unacknowledged', preview });
      const importable = preview.rows.filter(row => row.action !== 'rejected' && row.action !== 'same');
      if (!batch && importable.length === 0) {
        return { value: { ok: true, ...preview, imported: 0, batchId: '', batchState: 'unchanged',
          outcome: 'unchanged', alreadyUndone: false,
          indexRevision: knowledgeIndexStatus(preview.projectKey, scopeOptions).indexRevision } };
      }
      if (!batch) {
        const id = batchId();
        const snapshotPath = path.join(knowledgeHome(options), 'batches', id + '.json');
        const snapshots = importable.map(row => {
          const prior = knowledgeDocumentSnapshot(preview.projectKey, row.sourceId, {
            ...scopeOptions, visibility: preview.visibility,
          });
          if (prior.existed && !prior.contentVerified) {
            throw Object.assign(new Error('资料快照正文摘要不一致，已停止导入'), {
              code: 'snapshot_corrupt', sourceId: row.sourceId,
            });
          }
          let stagedObject = null;
          if (prior.existed) {
            stagedObject = stageSnapshotObject(knowledgeHome(options), prior.text);
            if (stagedObject.created) stagedObjects.push(stagedObject.path);
          }
          return {
            sourceId: row.sourceId,
            existed: prior.existed,
            priorHidden: prior.found === true && prior.hidden === true,
            prior: prior.found ? snapshotPriorRecord(prior) : null,
            priorDigest: prior.digest || stagedObject?.digest || '',
            priorContentPath: stagedObject?.path || '',
            postDigest: row.digest || '',
            postRevision: 0,
            semanticHash: row.semanticHash || '',
          };
        });
        batch = {
          batchId: id, packageDigest: preview.packageDigest, projectKey: preview.projectKey,
          visibility: preview.visibility, scope: preview.scope, state: 'in_progress',
          total: importable.length, succeeded: 0, failed: 0, snapshotPath,
          record: {
            publisher: preview.manifest.publisher, packageVersion: preview.manifest.packageVersion,
            packageDigest: preview.packageDigest, scopeKey: preview.targetKey,
            succeededSourceIds: [], failedItems: [], conflicts: [], exceptions: [],
            attempts: [{ at: nowIso(), imported: 0, state: 'in_progress' }], unprocessed: importable.length,
            needsReview: 0,
          },
          createdAt: nowIso(), updatedAt: nowIso(),
        };
        saveKnowledgePackageBatch(batch, scopeOptions);
        for (const snapshot of snapshots) {
          saveKnowledgeBatchItem({
            projectKey: preview.projectKey, visibility: preview.visibility, batchId: id,
            sourceId: snapshot.sourceId,
            docId: knowledgeDocumentIdFor(preview.projectKey, preview.visibility, snapshot.sourceId),
            priorExisted: snapshot.existed, priorHidden: snapshot.priorHidden,
            priorDigest: snapshot.priorDigest, priorContentPath: snapshot.priorContentPath,
            priorRecord: snapshot.prior || {}, postDigest: snapshot.postDigest,
            postRevision: 0, semanticHash: snapshot.semanticHash, state: 'pending',
            createdAt: batch.createdAt, updatedAt: batch.updatedAt,
          }, scopeOptions);
        }
        writeBatchSnapshot(snapshotPath, id, snapshots);
        stagedFiles.push(snapshotPath);
      }
      const record = batch.record || {};
      const completed = new Set(Array.isArray(record.succeededSourceIds) ? record.succeededSourceIds : []);
      let snapshots = readBatchSnapshots(batch.snapshotPath);
      if (!snapshots.length) snapshots = listKnowledgeBatchItems(batch.batchId, {
        ...scopeOptions, projectKey: preview.projectKey, visibility: preview.visibility,
      }).map(item => ({
        sourceId: item.sourceId, existed: item.priorExisted, priorHidden: item.priorHidden,
        prior: item.priorRecord || null, priorDigest: item.priorDigest,
        priorContentPath: item.priorContentPath, postDigest: item.postDigest,
        postRevision: item.postRevision, semanticHash: item.semanticHash,
      }));
      const snapshotById = new Map(snapshots.map(item => [item.sourceId, item]));
      const batchItems = new Map(listKnowledgeBatchItems(batch.batchId, {
        ...scopeOptions, projectKey: preview.projectKey, visibility: preview.visibility,
      }).map(item => [item.sourceId, item]));
      for (const snapshot of snapshots) {
        if (batchItems.has(snapshot.sourceId)) continue;
        const item = {
          projectKey: preview.projectKey, visibility: preview.visibility, batchId: batch.batchId,
          sourceId: snapshot.sourceId,
          docId: knowledgeDocumentIdFor(preview.projectKey, preview.visibility, snapshot.sourceId),
          priorExisted: snapshot.existed === true, priorHidden: snapshot.priorHidden === true,
          priorDigest: snapshot.priorDigest || '', priorContentPath: snapshot.priorContentPath || '',
          priorRecord: snapshot.prior || {}, postDigest: snapshot.postDigest || '',
          postRevision: Number(snapshot.postRevision) || 0, semanticHash: snapshot.semanticHash || '',
          state: completed.has(snapshot.sourceId) ? 'imported' : 'pending',
          createdAt: batch.createdAt, updatedAt: nowIso(),
        };
        saveKnowledgeBatchItem(item, scopeOptions);
        batchItems.set(snapshot.sourceId, item);
      }
      const exceptions = [];
      for (const sourceId of completed) {
        const docId = knowledgeDocumentIdFor(preview.projectKey, preview.visibility, sourceId);
        const state = knowledgeDocumentEventState(docId, { ...scopeOptions, visibility: preview.visibility });
        const lookup = knowledgeFindBatchImportEvent(docId, batch.batchId, { ...scopeOptions, visibility: preview.visibility });
        const current = knowledgeDocumentSnapshot(preview.projectKey, sourceId, {
          ...scopeOptions, visibility: preview.visibility,
        });
        const snapshot = snapshotById.get(sourceId);
        const stillEffective = lookup.event && state.head
          && Number(state.head.effective_event) === Number(lookup.event.seq)
          && (!snapshot?.postDigest || current.digest === snapshot.postDigest);
        if (stillEffective) continue;
        const effective = state.effective;
        const reason = effective?.kind === 'delete' ? 'user-deleted'
          : effective?.kind === 'import' && effective.batch_id !== batch.batchId ? 'later_batch'
            : snapshot?.postDigest && current.digest !== snapshot.postDigest ? 'user-edited' : 'user-edited';
        exceptions.push({
          sourceId, reason, effectiveSeq: effective ? Number(effective.seq) : null,
          currentDigest: current.digest || '', expectedDigest: snapshot?.postDigest || '',
          currentVisible: current.existed === true,
        });
      }
      const pendingRows = [];
      for (const row of preview.rows) {
        if (row.action === 'rejected' || row.action === 'same' || completed.has(row.sourceId)) continue;
        const item = row.item || {};
        const snapshot = snapshotById.get(row.sourceId);
        let predecessorMismatch = null;
        if (snapshot) {
          const current = knowledgeDocumentSnapshot(preview.projectKey, row.sourceId, {
            ...scopeOptions, visibility: preview.visibility,
          });
          if (snapshot.existed === true) {
            if (!current.existed) predecessorMismatch = current.found && current.hidden ? 'user-deleted' : 'predecessor-missing';
            else if (!current.contentVerified) predecessorMismatch = 'snapshot-mismatch';
            else {
              const prior = snapshot.prior && Object.keys(snapshot.prior).length
                ? normalizeKnowledgeRecord({ ...snapshot.prior, projectKey: preview.projectKey, visibility: preview.visibility })
                : null;
              const currentProjection = normalizeKnowledgeRecord({ ...current, projectKey: preview.projectKey, visibility: preview.visibility });
              if (prior && !compareKnowledgeRecords(prior, currentProjection).equivalent) predecessorMismatch = 'user-edited';
            }
          } else if (current.existed === true) {
            predecessorMismatch = 'user-created';
          }
        }
        if (predecessorMismatch) {
          exceptions.push({ sourceId: row.sourceId, reason: predecessorMismatch, currentVisible: false });
          const batchItem = batchItems.get(row.sourceId);
          if (batchItem) saveKnowledgeBatchItem({
            ...batchItem, state: 'needs_review', lastOperationId: options.operationId || '',
            result: { reason: predecessorMismatch }, updatedAt: nowIso(),
          }, scopeOptions);
        } else pendingRows.push(row);
      }
      if (exceptions.length > 0 && options.allowResumeWithExceptions !== true) {
        record.succeededSourceIds = [...completed];
        record.exceptions = exceptions;
        const unprocessed = [...batchItems.values()]
          .filter(item => item.state === 'pending' || item.state === 'failed').length;
        record.unprocessed = unprocessed;
        record.needsReview = exceptions.length;
        record.attempts = Array.isArray(record.attempts) ? record.attempts : [];
        record.attempts.push({
          at: nowIso(), imported: 0, failed: exceptions.map(item => item.sourceId).join(','),
          state: 'needs_review', reasons: exceptions.map(item => ({ sourceId: item.sourceId, reason: item.reason })),
        });
        batch.state = 'needs_review'; batch.record = record; batch.updatedAt = nowIso();
        batch.failed = [...batchItems.values()].filter(item => item.state === 'failed').length;
        batch.succeeded = completed.size;
        saveKnowledgePackageBatch(batch, scopeOptions);
        writeBatchSnapshot(batch.snapshotPath, batch.batchId, snapshots);
        recordKnowledgePackageImport({
          packageDigest: preview.packageDigest, publisher: preview.manifest.publisher,
          packageVersion: preview.manifest.packageVersion, generatedAt: preview.manifest.generatedAt,
          scope: preview.scope, projectKey: preview.projectKey, visibility: preview.visibility,
          status: 'needs_review',
          counts: {
            ...preview.counts, succeeded: completed.size, failed: batch.failed,
            needsReview: exceptions.length, unprocessed,
          },
        }, scopeOptions);
        return { value: { ok: true, ...preview, imported: 0, batchId: batch.batchId,
          batchState: 'needs_review', needsReview: exceptions, batchSucceeded: completed.size,
          unprocessed: record.unprocessed,
          indexRevision: knowledgeIndexStatus(preview.projectKey, scopeOptions).indexRevision } };
      }
      let imported = 0;
      let pendingError = null;
      let savepointIndex = 0;
      for (const row of pendingRows) {
        const item = row.item || {};
        const savepoint = 'saker_krow_' + (savepointIndex += 1);
        handle.db.exec('SAVEPOINT ' + savepoint);
        try {
          if (typeof options.beforeRowImport === 'function') options.beforeRowImport(row);
          const metadata = packageEntryMetadata(row, sourceManifest, item);
          const result = indexKnowledgeEntry({
            projectKey: preview.projectKey,
            visibility: preview.visibility,
            scope: preview.scope,
            sourceId: row.sourceId,
            sourceKind: item.kind || item.sourceKind || 'announcement',
            sourceLabel: row.sourceLabel || preview.manifest.publisher,
            sourceUrl: item.sourceUrl || item.url || '',
            title: row.title || row.sourceId,
            text: row.body,
            product: row.product,
            version: row.version,
            applicability: row.declaredApplicability || row.applicability,
            declaredApplicability: row.declaredApplicability || 'unknown',
            withdrawn: row.withdrawn === true,
            declaredConflict: item.sourceConflict === true,
            sourceDate: row.announcedAt,
            status: 'ready',
            metadata,
          }, { ...scopeOptions, visibility: preview.visibility, inTransaction: true, skipReconcile: true,
            eventKind: 'import', batchId: batch.batchId });
          if (result.reused) {
            throw Object.assign(new Error('预览与实际写入比较不一致，请重新预览'), {
              code: 'comparison_mismatch', sourceId: row.sourceId,
            });
          }
          const persisted = knowledgeDocumentSnapshot(preview.projectKey, row.sourceId, {
            ...scopeOptions, visibility: preview.visibility,
          });
          if (!row.semanticHash || persisted.semanticHash !== row.semanticHash) {
            throw Object.assign(new Error('写入后持久化投影与预览不一致，请重新核对'), {
              code: 'comparison_mismatch', sourceId: row.sourceId,
            });
          }
          handle.db.exec('RELEASE SAVEPOINT ' + savepoint);
          imported += 1;
          completed.add(row.sourceId);
          const lookup = knowledgeFindBatchImportEvent(
            knowledgeDocumentIdFor(preview.projectKey, preview.visibility, row.sourceId),
            batch.batchId, { ...scopeOptions, visibility: preview.visibility },
          );
          const snapshot = snapshotById.get(row.sourceId);
          if (snapshot) {
            snapshot.postDigest = result.digest || snapshot.postDigest;
            snapshot.postRevision = Number(result.revision) || snapshot.postRevision;
          }
          const existingItem = batchItems.get(row.sourceId) || {
            projectKey: preview.projectKey, visibility: preview.visibility, batchId: batch.batchId,
            sourceId: row.sourceId,
            docId: knowledgeDocumentIdFor(preview.projectKey, preview.visibility, row.sourceId),
            priorExisted: snapshot?.existed === true, priorHidden: snapshot?.priorHidden === true,
            priorDigest: snapshot?.priorDigest || '', priorContentPath: snapshot?.priorContentPath || '',
            priorRecord: snapshot?.prior || {},
            createdAt: batch.createdAt,
          };
          const savedItem = {
            ...existingItem,
            importSeq: lookup.event?.seq ?? null,
            postDigest: result.digest || snapshot?.postDigest || '',
            postRevision: Number(result.revision) || 0,
            semanticHash: snapshot?.semanticHash || result.semanticHash || '',
            state: 'imported', lastOperationId: options.operationId || '',
            result: { eventSeq: lookup.event?.seq ?? null },
            updatedAt: nowIso(),
          };
          saveKnowledgeBatchItem(savedItem, scopeOptions);
          batchItems.set(row.sourceId, savedItem);
          record.succeededSourceIds = [...completed];
          record.failedItems = [];
          record.exceptions = exceptions;
          record.needsReview = exceptions.length;
          record.unprocessed = Math.max(0, Number(batch.total) - completed.size);
          batch.state = 'in_progress'; batch.succeeded = completed.size; batch.failed = 0;
          batch.record = record; batch.updatedAt = nowIso();
          saveKnowledgePackageBatch(batch, scopeOptions);
          writeBatchSnapshot(batch.snapshotPath, batch.batchId, snapshots);
        } catch (error) {
          try { handle.db.exec('ROLLBACK TO SAVEPOINT ' + savepoint); } catch { /* savepoint may already be released */ }
          try { handle.db.exec('RELEASE SAVEPOINT ' + savepoint); } catch { /* already released */ }
          reconcileKnowledgeConflicts(preview.projectKey, {
            ...scopeOptions, visibility: preview.visibility, bumpRevisionOnChange: true,
          });
          record.failedItems = [{ index: row.index, sourceId: row.sourceId, error: String(error?.message || error),
            code: error?.code || '' }];
          record.exceptions = exceptions;
          record.needsReview = exceptions.length;
          record.unprocessed = Math.max(0, Number(batch.total) - completed.size - 1);
          record.attempts = Array.isArray(record.attempts) ? record.attempts : [];
          record.attempts.push({ at: nowIso(), imported, failed: row.sourceId, state: 'incomplete' });
          batch.state = 'incomplete'; batch.succeeded = completed.size; batch.failed = 1;
          batch.record = record; batch.updatedAt = nowIso();
          const batchItem = batchItems.get(row.sourceId);
          if (batchItem) saveKnowledgeBatchItem({
            ...batchItem, state: 'failed', result: { error: String(error?.message || error), code: error?.code || '' },
            lastOperationId: options.operationId || '', updatedAt: nowIso(),
          }, scopeOptions);
          saveKnowledgePackageBatch(batch, scopeOptions);
          writeBatchSnapshot(batch.snapshotPath, batch.batchId, snapshots);
          recordKnowledgePackageImport({
            packageDigest: preview.packageDigest, publisher: preview.manifest.publisher,
            packageVersion: preview.manifest.packageVersion, generatedAt: preview.manifest.generatedAt,
            scope: preview.scope, projectKey: preview.projectKey, visibility: preview.visibility,
            status: 'incomplete',
            counts: { ...preview.counts, succeeded: completed.size, failed: 1 },
          }, scopeOptions);
          const wrapped = new Error('资料包导入未完成：已成功 ' + completed.size + ' 条，失败 1 条（'
            + row.sourceId + '）。重试同一资料包会继续，不会重复导入。'
            + (error?.message ? ' 原因：' + error.message : ''));
          wrapped.code = error?.code === 'comparison_mismatch' ? 'comparison_mismatch' : 'package_import_incomplete';
          wrapped.batchId = batch.batchId;
          wrapped.succeeded = completed.size;
          wrapped.failed = 1;
          wrapped.causeCode = error?.code || '';
          pendingError = wrapped;
          break;
        }
      }
      if (pendingError) return { pendingError };
      reconcileKnowledgeConflicts(preview.projectKey, {
        ...scopeOptions, visibility: preview.visibility, bumpRevisionOnChange: true,
      });
      record.succeededSourceIds = [...completed];
      record.failedItems = [];
      record.exceptions = [];
      record.keptExceptions = exceptions;
      record.needsReview = 0;
      record.unprocessed = 0;
      record.attempts = Array.isArray(record.attempts) ? record.attempts : [];
      record.attempts.push({ at: nowIso(), imported, failed: '', state: exceptions.length ? 'completed_with_exceptions' : 'completed' });
      batch.state = exceptions.length ? 'completed_with_exceptions' : 'completed';
      batch.succeeded = completed.size; batch.failed = 0;
      batch.record = record; batch.updatedAt = nowIso();
      saveKnowledgePackageBatch(batch, scopeOptions);
      writeBatchSnapshot(batch.snapshotPath, batch.batchId, snapshots);
      recordKnowledgePackageImport({
        packageDigest: preview.packageDigest, publisher: preview.manifest.publisher,
        packageVersion: preview.manifest.packageVersion, generatedAt: preview.manifest.generatedAt,
        scope: preview.scope, projectKey: preview.projectKey, visibility: preview.visibility,
        status: exceptions.length ? 'completed_with_exceptions' : 'imported', counts: preview.counts,
      }, scopeOptions);
      return { value: { ok: true, ...preview, imported, batchId: batch.batchId, batchState: batch.state,
        batchSucceeded: completed.size, needsReview: exceptions, unprocessed: 0,
        indexRevision: knowledgeIndexStatus(preview.projectKey, scopeOptions).indexRevision } };
    });
  } catch (error) {
    for (const file of stagedFiles) {
      try { fs.unlinkSync(file); } catch { /* staged file may already be gone */ }
    }
    if (stagedObjects.length) {
      const dbFile = options.dbPath ? path.resolve(options.dbPath) : path.join(knowledgeHome(options), 'index-v1.db');
      let db = null;
      try {
        db = new DatabaseSync(dbFile);
        for (const objectFile of stagedObjects) {
          const referenced = db.prepare('SELECT 1 FROM knowledge_batch_items WHERE prior_content_path=? LIMIT 1')
            .get(objectFile);
          if (!referenced) {
            try { fs.unlinkSync(objectFile); } catch { /* concurrently shared or already gone */ }
          }
        }
      } catch {
        /* Leave content-addressed objects when ownership cannot be proven. */
      } finally {
        try { db?.close(); } catch { /* already closed */ }
      }
    }
    throw error;
  }
  if (outcome.pendingError) throw outcome.pendingError;
  return outcome.value;
}

function loadRollbackEntries(batch, scopeOptions) {
  const batchItems = listKnowledgeBatchItems(batch.batchId, {
    ...scopeOptions, projectKey: batch.projectKey, visibility: batch.visibility,
  });
  const fileSnapshots = readBatchSnapshots(batch.snapshotPath);
  const byFile = new Map(fileSnapshots.map(item => [item.sourceId, item]));
  const fromItems = batchItems.filter(item => ['imported', 'kept', 'needs_review'].includes(item.state) || item.importSeq);
  const succeeded = new Set(Array.isArray(batch.record?.succeededSourceIds) && batch.record.succeededSourceIds.length
    ? batch.record.succeededSourceIds
    : fromItems.map(item => item.sourceId));
  if (succeeded.size > 0 && fileSnapshots.length === 0) {
    return { error: 'snapshot-missing', sourceId: '', succeeded };
  }
  if (batchItems.length > 0 && fileSnapshots.length > 0) {
    for (const sourceId of succeeded) {
      if (!byFile.has(sourceId)) return { error: 'snapshot-missing', sourceId, succeeded };
    }
  }
  const entries = [];
  for (const sourceId of succeeded) {
    const item = batchItems.find(row => row.sourceId === sourceId) || null;
    const file = byFile.get(sourceId) || null;
    const priorBase = item?.priorRecord || file?.prior || null;
    const priorExisted = item ? item.priorExisted : file?.existed === true;
    const priorHidden = item ? item.priorHidden : (file?.priorHidden === true || priorBase?.hidden === true);
    let prior = priorBase ? { ...priorBase } : null;
    const priorContentPath = item?.priorContentPath || file?.priorContentPath || '';
    const priorDigest = item?.priorDigest || file?.priorDigest || priorBase?.digest || '';
    if (priorExisted) {
      let text = prior?.text || '';
      if (!text && priorContentPath && fs.existsSync(priorContentPath)) {
        try { text = fs.readFileSync(priorContentPath, 'utf8'); } catch { text = ''; }
      }
      if (!text) return { error: 'snapshot-missing', sourceId, succeeded };
      const normalized = normalizeKnowledgeEntryText(text);
      const digest = sha(Buffer.from(normalized, 'utf8'));
      if (priorDigest && digest !== priorDigest) return { error: 'snapshot-corrupt', sourceId, succeeded };
      if (!priorDigest && prior?.digest && digest !== prior.digest) {
        return { error: 'snapshot-corrupt', sourceId, succeeded };
      }
      prior = { ...(prior || {}), text: normalized, digest: digest };
    }
    entries.push({
      sourceId, priorExisted, priorHidden, prior,
      postDigest: item?.postDigest || file?.postDigest || '',
      postRevision: Number(item?.postRevision || file?.postRevision) || 0,
    });
  }
  return { entries, succeeded };
}

function rollbackFieldDiff(current, prior, priorHidden) {
  const changes = [];
  if (!prior) return changes;
  for (const field of ['title', 'product', 'version', 'sourceLabel', 'sourceUrl', 'sourceDate',
    'applicability', 'withdrawn']) {
    const before = field === 'withdrawn' ? current.withdrawn === true : current[field];
    const after = field === 'withdrawn' ? prior.withdrawn === true : prior[field];
    if (JSON.stringify(before ?? '') !== JSON.stringify(after ?? '')) {
      changes.push({ field, before: before ?? '', after: after ?? '' });
    }
  }
  if (String(current.digest || '') !== String(prior.digest || '')) {
    changes.push({ field: 'content', before: String(current.digest || '').slice(0, 16),
      after: String(prior.digest || '').slice(0, 16) });
  }
  return changes;
}

function inspectRollback(batch, entries, scopeOptions) {
  const items = [];
  const conflicts = [];
  let recoverable = 0;
  let unchanged = 0;
  for (const entry of entries) {
    const current = knowledgeDocumentSnapshot(batch.projectKey, entry.sourceId, {
      ...scopeOptions, visibility: batch.visibility,
    });
    const docId = knowledgeDocumentIdFor(batch.projectKey, batch.visibility, entry.sourceId);
    const eventState = knowledgeDocumentEventState(docId, {
      ...scopeOptions, visibility: batch.visibility, create: false,
    });
    const lookup = knowledgeFindBatchImportEvent(docId, batch.batchId, {
      ...scopeOptions, visibility: batch.visibility,
    });
    const effectiveSeq = eventState.head && eventState.head.effective_event !== null
      && eventState.head.effective_event !== undefined ? Number(eventState.head.effective_event) : null;
    if (lookup.undone) {
      unchanged += 1;
      items.push({
        sourceId: entry.sourceId, plannedAction: 'unchanged', action: 'unchanged', state: 'unchanged',
        reason: 'already_undone', currentDigest: current.digest || '', expectedDigest: entry.postDigest || '',
      });
      continue;
    }
    let active = false;
    let conflictReason = '';
    if (lookup.event) {
      active = effectiveSeq === Number(lookup.event.seq);
      if (active && entry.postDigest && current.digest !== entry.postDigest) {
        active = false;
        conflictReason = 'user-edited';
      }
      if (!active && !conflictReason) {
        const effective = eventState.effective;
        conflictReason = effective?.kind === 'delete' ? 'user-deleted'
          : effective?.kind === 'import' && effective.batch_id !== batch.batchId ? 'later_batch'
            : 'user-edited';
      }
    } else {
      const changedAfterImport = (entry.postDigest && current.digest !== entry.postDigest)
        || (entry.postRevision > 0 && Number(current.revision) !== entry.postRevision);
      if (changedAfterImport) conflictReason = current.found && current.hidden ? 'user-deleted' : 'user-edited';
      else if (current.found && current.hidden) conflictReason = 'user-deleted';
      else active = true;
    }
    if (!active) {
      const conflict = {
        sourceId: entry.sourceId, reason: conflictReason || 'chain-mismatch',
        message: conflictReason === 'later_batch' ? '后续批次仍有效，请先处理后续批次'
          : conflictReason === 'user-deleted' ? '该资料已被人工删除，将保留个人状态'
            : '该资料已被人工修改，将保留个人内容',
        currentRevision: current.revision || 0, expectedDigest: entry.postDigest || '',
        expectedRevision: entry.postRevision || 0,
        effectiveBatchId: eventState.effective?.batch_id || '',
        currentDigest: current.digest || '', currentVisible: current.existed === true,
      };
      conflicts.push(conflict);
      items.push({
        sourceId: entry.sourceId, plannedAction: 'blocked', action: 'blocked', state: 'blocked',
        reason: conflict.reason, conflict,
      });
      continue;
    }
    const priorActive = entry.priorExisted === true && entry.priorHidden !== true
      && entry.prior && entry.prior.hidden !== true;
    if (priorActive && current.found && current.hidden) {
      const conflict = {
        sourceId: entry.sourceId, reason: 'user-deleted', message: '该资料已被人工删除，将保留个人状态',
        currentRevision: current.revision || 0, expectedDigest: entry.postDigest || '',
        expectedRevision: entry.postRevision || 0, currentDigest: current.digest || '', currentVisible: false,
      };
      conflicts.push(conflict);
      items.push({
        sourceId: entry.sourceId, plannedAction: 'blocked', action: 'blocked', state: 'blocked',
        reason: conflict.reason, conflict,
      });
      continue;
    }
    const plannedAction = priorActive ? (current.existed ? 'restore' : 'restore') : 'remove';
    if (!priorActive && !current.existed && !current.found) {
      unchanged += 1;
      items.push({
        sourceId: entry.sourceId, plannedAction: 'unchanged', action: 'unchanged', state: 'unchanged',
        reason: 'already_absent', currentDigest: current.digest || '', expectedDigest: entry.postDigest || '',
      });
      continue;
    }
    recoverable += 1;
    items.push({
      sourceId: entry.sourceId, plannedAction,
      action: plannedAction, state: 'planned',
      reason: '',
      changes: priorActive ? rollbackFieldDiff(current, entry.prior, entry.priorHidden)
        : [{ field: 'visibility', before: current.existed ? '可见' : '已删除',
          after: entry.priorHidden ? '保持已删除' : '删除本次导入' }],
      currentDigest: current.digest || '', expectedDigest: entry.postDigest || '',
    });
  }
  return { items, conflicts, recoverable, unchanged };
}

function rollbackReadSet(batch, scopeOptions) {
  const scopeKey = batch.visibility === 'global' ? 'public' : batch.projectKey;
  const heads = knowledgeScopeHeads(batch.projectKey, { ...scopeOptions, visibility: batch.visibility });
  const readsetDigest = sha(JSON.stringify({
    version: 2, scopeKey, batchId: batch.batchId, state: batch.state, updatedAt: batch.updatedAt,
    heads,
  }));
  return {
    scopeKey, heads, readsetDigest,
    previewId: sha(['rollback-v2', scopeKey, batch.batchId, readsetDigest].join('\0')),
  };
}

export function previewKnowledgePackageRollback(batchIdValue, options = {}) {
  const storage = { home: options.home, dbPath: options.dbPath };
  return withKnowledgeWriteTransaction(storage, handle => {
    const scopeOptions = { ...storage, handle, inTransaction: true };
    const batch = getKnowledgePackageBatch(batchIdValue, scopeOptions);
    if (!batch) throw Object.assign(new Error('资料包批次不存在'), { code: 'batch_not_found' });
    const readset = rollbackReadSet(batch, scopeOptions);
    const loaded = loadRollbackEntries(batch, scopeOptions);
    if (loaded.error) {
      const conflict = {
        sourceId: loaded.sourceId || '', reason: loaded.error,
        message: loaded.error === 'snapshot-corrupt' ? '还原快照损坏，已保护当前资料' : '还原快照缺失或损坏，已保护当前资料',
      };
      return {
        ok: true, batchId: batch.batchId, scopeKey: readset.scopeKey, visibility: batch.visibility,
        projectKey: batch.projectKey, previewId: readset.previewId, readsetDigest: readset.readsetDigest,
        recoverable: 0, unchanged: 0, included: 0, conflicts: [conflict], items: [],
        outcome: 'blocked', canPartial: false,
      };
    }
    const inspected = inspectRollback(batch, loaded.entries, scopeOptions);
    const included = loaded.entries.length;
    return {
      ok: true, batchId: batch.batchId, packageDigest: batch.packageDigest,
      scopeKey: readset.scopeKey, visibility: batch.visibility, projectKey: batch.projectKey,
      previewId: readset.previewId, readsetDigest: readset.readsetDigest,
      recoverable: inspected.recoverable, unchanged: inspected.unchanged, included,
      conflicts: inspected.conflicts, items: inspected.items,
      outcome: inspected.conflicts.length
        ? (inspected.recoverable > 0 ? 'partial' : 'blocked')
        : (inspected.recoverable > 0 ? 'complete' : 'unchanged'),
      canPartial: inspected.conflicts.length > 0 && inspected.recoverable > 0,
    };
  });
}

export function resolveKnowledgePackageBatch(batchIdValue, options = {}) {
  const action = String(options.action || '');
  if (!['keep_personal', 'cancel'].includes(action)) {
    throw Object.assign(new Error('未知的批次处理动作'), { code: 'batch_action_invalid' });
  }
  const storage = { home: options.home, dbPath: options.dbPath };
  return withKnowledgeWriteTransaction(storage, handle => {
    const scopeOptions = { ...storage, handle, inTransaction: true };
    const batch = getKnowledgePackageBatch(batchIdValue, scopeOptions);
    if (!batch) throw Object.assign(new Error('资料包批次不存在'), { code: 'batch_not_found' });
    if (action === 'cancel') {
      return { ok: true, batchId: batch.batchId, outcome: 'cancelled', state: batch.state, changed: false };
    }
    const record = batch.record || {};
    const exceptions = Array.isArray(record.exceptions) ? record.exceptions : [];
    for (const exception of exceptions) {
      const item = listKnowledgeBatchItems(batch.batchId, scopeOptions).find(row => row.sourceId === exception.sourceId);
      if (!item) continue;
      saveKnowledgeBatchItem({
        ...item, state: 'kept', lastOperationId: options.operationId || '',
        result: { ...item.result, kept: true, reason: exception.reason }, updatedAt: nowIso(),
      }, scopeOptions);
    }
    record.keptExceptions = [...new Set([
      ...(Array.isArray(record.keptExceptions) ? record.keptExceptions : []), ...exceptions,
    ])];
    record.exceptions = [];
    record.needsReview = 0;
    const items = listKnowledgeBatchItems(batch.batchId, scopeOptions);
    const succeededIds = new Set(Array.isArray(record.succeededSourceIds) ? record.succeededSourceIds : []);
    const nonSucceededKept = record.keptExceptions
      .filter(item => !succeededIds.has(item.sourceId)).length;
    const itemUnprocessed = items.filter(item => item.state === 'pending' || item.state === 'failed').length;
    record.unprocessed = items.length
      ? itemUnprocessed
      : Math.max(0, Number(batch.total) - succeededIds.size - nonSucceededKept);
    batch.state = 'completed_with_exceptions';
    batch.record = record; batch.updatedAt = nowIso();
    batch.succeeded = succeededIds.size;
    batch.failed = Math.max(0, record.unprocessed);
    saveKnowledgePackageBatch(batch, scopeOptions);
    recordKnowledgePackageImport({
      packageDigest: batch.packageDigest, publisher: batch.record?.publisher || '',
      packageVersion: batch.record?.packageVersion || '', generatedAt: '',
      scope: batch.scope, projectKey: batch.projectKey, visibility: batch.visibility,
      status: 'completed_with_exceptions',
      counts: {
        succeeded: succeededIds.size, failed: batch.failed, keptExceptions: record.keptExceptions.length,
        unprocessed: record.unprocessed,
      },
    }, scopeOptions);
    return { ok: true, batchId: batch.batchId, outcome: 'completed_with_exceptions',
      state: batch.state, kept: exceptions.length, unprocessed: record.unprocessed };
  });
}

export function rollbackKnowledgePackageBatch(batchIdValue, options = {}) {
  const storage = { home: options.home, dbPath: options.dbPath };
  return withKnowledgeWriteTransaction(storage, handle => {
    const scopeOptions = { ...storage, handle, inTransaction: true };
    const batch = getKnowledgePackageBatch(batchIdValue, scopeOptions);
    if (!batch) throw Object.assign(new Error('资料包批次不存在'), { code: 'batch_not_found' });
    const operationId = String(options.operationId || '');
    const scopeKey = batch.visibility === 'global' ? 'public' : batch.projectKey;
    const fingerprint = sha(JSON.stringify({ batchId: batch.batchId, scopeKey, kind: 'rollback' }));
    if (operationId) {
      const prior = handle.db.prepare(`SELECT * FROM knowledge_operation_receipts
        WHERE project_key=? AND visibility=? AND operation_id=?`).get(batch.projectKey, batch.visibility, operationId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) {
          throw Object.assign(new Error('相同操作号对应不同的回退请求'), { code: 'operation_mismatch' });
        }
        let stored = {};
        try { stored = JSON.parse(prior.result || '{}'); } catch { stored = {}; }
        return { ...stored, replayed: true, operationId };
      }
    }
    const previousSucceeded = Array.isArray(batch.record?.succeededSourceIds)
      ? batch.record.succeededSourceIds.length : Number(batch.succeeded) || 0;
    if (batch.state === 'rolled_back') {
      const result = {
        ok: true, batchId: batch.batchId, state: 'rolled_back', outcome: 'unchanged',
        code: 'already_undone', alreadyUndone: true, restored: 0, removed: 0, unchanged: previousSucceeded,
        blocked: 0, included: previousSucceeded, conflicts: [], items: [], replayed: false,
        operationId, indexRevision: knowledgeIndexStatus(batch.projectKey, scopeOptions).indexRevision,
      };
      if (operationId) {
        handle.db.prepare(`INSERT INTO knowledge_operation_receipts
          (project_key,visibility,operation_id,fingerprint,status,result,created_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_key,visibility,operation_id) DO UPDATE SET
          fingerprint=excluded.fingerprint,status=excluded.status,result=excluded.result`)
          .run(batch.projectKey, batch.visibility, operationId, fingerprint, result.outcome,
            JSON.stringify(result), nowIso());
      }
      return result;
    }
    const readset = rollbackReadSet(batch, scopeOptions);
    const requiresPreview = options.requirePreview === true || options.previewId !== undefined;
    if (requiresPreview) {
      if (typeof options.previewId !== 'string' || !options.previewId.trim()) {
        throw Object.assign(new Error('回退前需要先生成预览，请重新核对'), { code: 'preview_required' });
      }
      if (options.previewId !== readset.previewId) {
        throw Object.assign(new Error('资料已变化，请重新核对回退预览'), {
          code: 'stale_preview', currentPreviewId: readset.previewId,
        });
      }
    }
    const loaded = loadRollbackEntries(batch, scopeOptions);
    if (loaded.error) {
      const conflict = {
        sourceId: loaded.sourceId || '', reason: loaded.error,
        message: loaded.error === 'snapshot-corrupt' ? '还原快照损坏，已保护当前资料' : '还原快照缺失或损坏，已保护当前资料',
      };
      const result = {
        ok: true, batchId: batch.batchId, state: 'rollback_conflict', outcome: 'blocked',
        restored: 0, removed: 0, unchanged: 0, blocked: 1, included: 1, conflicts: [conflict],
        items: [{ sourceId: loaded.sourceId || '', action: 'blocked', state: 'blocked', reason: loaded.error }],
        replayed: false, operationId, indexRevision: knowledgeIndexStatus(batch.projectKey, scopeOptions).indexRevision,
      };
      const record = { ...(batch.record || {}), conflicts: [conflict], previewBlockedAt: nowIso() };
      batch.state = 'rollback_conflict'; batch.record = record; batch.updatedAt = nowIso();
      saveKnowledgePackageBatch(batch, scopeOptions);
      if (operationId) {
        handle.db.prepare(`INSERT INTO knowledge_operation_receipts
          (project_key,visibility,operation_id,fingerprint,status,result,created_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_key,visibility,operation_id) DO UPDATE SET
          fingerprint=excluded.fingerprint,status=excluded.status,result=excluded.result`)
          .run(batch.projectKey, batch.visibility, operationId, fingerprint, result.outcome,
            JSON.stringify(result), nowIso());
      }
      return result;
    }
    const inspected = inspectRollback(batch, loaded.entries, scopeOptions);
    const conflicts = inspected.conflicts;
    const included = loaded.entries.length;
    if (conflicts.length > 0 && options.allowPartial !== true) {
      const record = { ...(batch.record || {}), conflicts, previewBlockedAt: nowIso() };
      batch.state = 'rollback_conflict'; batch.record = record; batch.updatedAt = nowIso();
      saveKnowledgePackageBatch(batch, scopeOptions);
      const result = {
        ok: true, batchId: batch.batchId, state: 'rollback_conflict', outcome: 'blocked',
        restored: 0, removed: 0, unchanged: inspected.unchanged, blocked: included - inspected.unchanged,
        recoverable: inspected.recoverable, included, conflicts,
        items: inspected.items.map(item => item.state === 'planned'
          ? { ...item, action: 'blocked', state: 'blocked', reason: 'partial_not_confirmed' } : item),
        replayed: false, operationId,
        indexRevision: knowledgeIndexStatus(batch.projectKey, scopeOptions).indexRevision,
      };
      if (operationId) {
        handle.db.prepare(`INSERT INTO knowledge_operation_receipts
          (project_key,visibility,operation_id,fingerprint,status,result,created_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_key,visibility,operation_id) DO UPDATE SET
          fingerprint=excluded.fingerprint,status=excluded.status,result=excluded.result`)
          .run(batch.projectKey, batch.visibility, operationId, fingerprint, result.outcome,
            JSON.stringify(result), nowIso());
      }
      return result;
    }
    let restored = 0;
    let removed = 0;
    let unchanged = 0;
    const resultItems = [];
    for (const planned of inspected.items) {
      if (planned.state === 'blocked') {
        resultItems.push(planned);
        continue;
      }
      if (planned.state === 'unchanged') {
        unchanged += 1;
        resultItems.push(planned);
        continue;
      }
      const entry = loaded.entries.find(row => row.sourceId === planned.sourceId);
      const current = knowledgeDocumentSnapshot(batch.projectKey, entry.sourceId, {
        ...scopeOptions, visibility: batch.visibility,
      });
      const docId = knowledgeDocumentIdFor(batch.projectKey, batch.visibility, entry.sourceId);
      const lookup = knowledgeFindBatchImportEvent(docId, batch.batchId, {
        ...scopeOptions, visibility: batch.visibility,
      });
      const undoMeta = {
        eventKind: 'undo', batchId: batch.batchId,
        targetSeq: lookup.event ? Number(lookup.event.seq) : undefined,
        effectiveAfter: lookup.event ? lookup.event.prior_effective : undefined,
      };
      if (planned.plannedAction === 'restore') {
        const prior = entry.prior;
        if (!prior || !prior.text) {
          resultItems.push({ ...planned, action: 'blocked', state: 'blocked', reason: 'snapshot-missing' });
          conflicts.push({ sourceId: entry.sourceId, reason: 'snapshot-missing', message: '还原快照缺失或损坏，已保护当前资料' });
          continue;
        }
        try {
          indexKnowledgeEntry({
            projectKey: batch.projectKey, visibility: batch.visibility, scope: batch.scope,
            sourceId: entry.sourceId, sourceKind: prior.sourceKind, sourceLabel: prior.sourceLabel,
            sourceUrl: prior.sourceUrl || '', title: prior.title, text: prior.text,
            product: prior.product || '', version: prior.version || '',
            applicability: prior.applicability || 'unknown', sourceDate: prior.sourceDate || '',
            status: prior.status || 'ready', metadata: prior.metadata || {},
          }, {
            ...scopeOptions, visibility: batch.visibility, skipReconcile: true,
            expectedRevision: current.existed ? current.revision : undefined, ...undoMeta,
          });
          restored += 1;
          resultItems.push({
            ...planned, action: 'restore', state: 'restored',
            currentDigest: current.digest || '', restoredDigest: prior.digest || '',
          });
        } catch (error) {
          if (!['revision_conflict', 'digest_conflict'].includes(error?.code)) throw error;
          conflicts.push({ sourceId: entry.sourceId, reason: 'chain-mismatch',
            message: String(error?.message || error) });
          resultItems.push({ ...planned, action: 'blocked', state: 'blocked', reason: 'chain-mismatch' });
        }
      } else {
        try {
          if (current.existed) {
            deleteKnowledgeEntry(batch.projectKey, entry.sourceId, {
              ...scopeOptions, visibility: batch.visibility, expectedRevision: current.revision, ...undoMeta,
            });
            removed += 1;
            resultItems.push({ ...planned, action: 'remove', state: 'removed', currentDigest: current.digest || '' });
          } else {
            unchanged += 1;
            resultItems.push({ ...planned, action: 'unchanged', state: 'unchanged', reason: 'already_absent' });
          }
        } catch (error) {
          if (!['revision_conflict', 'digest_conflict'].includes(error?.code)) throw error;
          conflicts.push({ sourceId: entry.sourceId, reason: 'chain-mismatch',
            message: String(error?.message || error) });
          resultItems.push({ ...planned, action: 'blocked', state: 'blocked', reason: 'chain-mismatch' });
        }
      }
    }
    reconcileKnowledgeConflicts(batch.projectKey, {
      ...scopeOptions, visibility: batch.visibility, bumpRevisionOnChange: true,
    });
    const state = conflicts.length ? 'rollback_conflict' : 'rolled_back';
    const record = {
      ...(batch.record || {}),
      conflicts, items: resultItems,
      rollback: { restored, removed, unchanged, at: nowIso() },
    };
    batch.state = state; batch.record = record; batch.updatedAt = nowIso();
    saveKnowledgePackageBatch(batch, scopeOptions);
    const blocked = resultItems.filter(item => item.state === 'blocked').length;
    const outcome = conflicts.length
      ? (restored || removed ? 'partial' : 'blocked')
      : (restored || removed ? 'complete' : 'unchanged');
    const result = {
      ok: true, batchId: batch.batchId, state, outcome,
      restored, removed, unchanged, blocked, recoverable: inspected.recoverable,
      included, conflicts, items: resultItems, replayed: false, operationId,
      indexRevision: knowledgeIndexStatus(batch.projectKey, scopeOptions).indexRevision,
    };
    if (operationId) {
      handle.db.prepare(`INSERT INTO knowledge_operation_receipts
        (project_key,visibility,operation_id,fingerprint,status,result,created_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_key,visibility,operation_id) DO UPDATE SET
        fingerprint=excluded.fingerprint,status=excluded.status,result=excluded.result`)
        .run(batch.projectKey, batch.visibility, operationId, fingerprint, result.outcome, JSON.stringify(result), nowIso());
    }
    if (state === 'rolled_back' || outcome === 'partial') {
      recordKnowledgePackageImport({
        packageDigest: batch.packageDigest,
        publisher: batch.record?.publisher || '', packageVersion: batch.record?.packageVersion || '',
        generatedAt: '', scope: batch.scope, projectKey: batch.projectKey, visibility: batch.visibility,
        status: state === 'rolled_back' ? 'rolled_back' : 'rollback_conflict',
        counts: { ...(batch.record?.counts || {}), restored, removed, unchanged, blocked },
      }, scopeOptions);
    }
    return result;
  });
}

export function knowledgePackageImports(options = {}) {
  return listKnowledgePackageImports(options);
}

export function announcementApplicabilityLabel(value) {
  return ({ applicable: '适用', 'not-applicable': '不适用', unknown: '未知',
    'source-conflict': '来源冲突' })[value] || '未知';
}
