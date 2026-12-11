import { createHash } from 'node:crypto';
import path from 'node:path';
import { readZipEntries } from './project-documents.js';
import {
  indexKnowledgeEntry,
  knowledgeEntryIdentity,
  knowledgeIndexStatus,
  listKnowledgeEntries,
  listKnowledgePackageImports,
  recordKnowledgePackageImport,
} from './knowledge-index.js';

const PUBLIC_PROJECT = '__public__';
const sha = value => createHash('sha256').update(value).digest('hex');
const text = value => String(value ?? '').trim();
const iso = value => {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
};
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
  const product = text(item.product);
  const version = text(item.version || item.versionRange);
  const conditions = text(item.conditions || item.configuration);
  const affectedScope = text(item.affectedScope || item.affected || item.affectedComponents);
  const fixedVersion = text(item.fixedVersion || item.fixed);
  const announcedAt = iso(item.publishedAt || item.sourceDate || item.date);
  const withdrawn = item.withdrawn === true;
  const sourceConflict = item.sourceConflict === true;
  const announcement = {
    identifier, source: sourceLabel, sourceUrl: text(item.sourceUrl || item.url),
    publishedAt: announcedAt, affectedScope, fixedVersion, conditions,
    withdrawn, sourceConflict, knownExploited: item.knownExploited === true,
    license: text(item.license),
  };
  let applicability = 'unknown';
  if (sourceConflict) applicability = 'source-conflict';
  else if (withdrawn) applicability = 'not-applicable';
  else if (text(item.applicability) === 'applicable' || text(item.applicability) === '适用')
    applicability = 'applicable';
  else if (text(item.applicability) === 'not-applicable' || text(item.applicability) === '不适用')
    applicability = 'not-applicable';
  return {
    sourceId, identifier, sourceLabel, product, version, conditions, affectedScope, fixedVersion,
    announcedAt, withdrawn, sourceConflict, announcement, applicability,
    title: text(item.title) || identifier || sourceId,
    sourceKind: text(item.kind || item.sourceKind) || 'announcement',
    body: String(body || ''),
    digest: sha(Buffer.from(String(body || ''), 'utf8')),
  };
}

function standardReasons(entry) {
  const reasons = [];
  if (!entry.sourceId) reasons.push('缺少来源 ID');
  if (!entry.title) reasons.push('缺少标题');
  if (!entry.body.trim()) reasons.push('正文为空');
  return reasons;
}

export function previewKnowledgePackage(buffer, options = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length)
    throw Object.assign(new Error('资料包为空'), { code: 'package_empty' });
  const scope = knowledgeScopeIdentity(options.scope, options.projectKey);
  const entries = readZipEntries(buffer);
  const manifest = manifestOf(entries);
  const seen = new Set();
  const current = listKnowledgeEntries(scope.projectKey, {
    visibility: scope.visibility, limit: 100, home: options.home, dbPath: options.dbPath,
  }).rows;
  const byIdentity = new Map(current.map(row => [row.sourceId, row]));
  const identifierSources = new Map();
  current.forEach(row => {
    const identifier = String(row.announcement?.identifier || row.sourceId || '').toLowerCase();
    if (!identifierSources.has(identifier)) identifierSources.set(identifier, new Set());
    identifierSources.get(identifier).add(row.sourceId);
  });
  const rows = manifest.contents.map((item, index) => {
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
      rejected.push(...standardReasons(entry));
      const identifierKey = String(entry.identifier || '').toLowerCase();
      const sources = identifierSources.get(identifierKey) || new Set();
      if (sources.size && !sources.has(entry.sourceId) && !manifest.allowCrossSourceConflict) {
        entry.sourceConflict = true;
        entry.announcement.sourceConflict = true;
        entry.applicability = 'source-conflict';
      }
    }
    if (entry?.sourceId && seen.has(entry.sourceId)) rejected.push('资料包内来源 ID 重复');
    if (entry?.sourceId) seen.add(entry.sourceId);
    const existing = entry?.sourceId ? byIdentity.get(entry.sourceId) : null;
    let action = rejected.length ? 'rejected' : !existing ? 'new'
      : existing.digest === entry.digest && existing.withdrawn === entry.withdrawn ? 'same' : 'update';
    return {
      index: index + 1, action, relative, sourceId: entry?.sourceId || '',
      identifier: entry?.identifier || '', title: entry?.title || '',
      sourceLabel: entry?.sourceLabel || '', product: entry?.product || '',
      version: entry?.version || '', announcedAt: entry?.announcedAt || '',
      applicability: entry?.applicability || 'unknown', withdrawn: entry?.withdrawn === true,
      reasons: rejected, digest: entry?.digest || providedDigest, item, body: entry?.body || '',
    };
  });
  const counts = rows.reduce((out, row) => { out[row.action] += 1; return out; }, {
    new: 0, update: 0, same: 0, rejected: 0,
  });
  return {
    ok: true, packageDigest: sha(buffer), scope: scope.scope, projectKey: scope.projectKey,
    targetKey: scope.scope,
    visibility: scope.visibility, indexRevision: knowledgeIndexStatus(scope.projectKey, {
      home: options.home, dbPath: options.dbPath,
    }).indexRevision,
    manifest: {
      formatVersion: 1, publisher: manifest.publisher, packageVersion: manifest.packageVersion,
      generatedAt: manifest.generatedAt, license: manifest.license,
    },
    counts, rows,
  };
}

export function importKnowledgePackage(buffer, options = {}) {
  const preview = previewKnowledgePackage(buffer, options);
  if (options.confirmPreview === true && !options.expectedTargetKey)
    throw Object.assign(new Error('资料包预览缺少目标范围，请重新预览'), { code: 'package_target_required' });
  if (options.expectedTargetKey && String(options.expectedTargetKey) !== preview.targetKey)
    throw Object.assign(new Error('资料包预览属于其他范围，请重新预览'), { code: 'package_target_changed' });
  if (options.expectedPackageDigest && String(options.expectedPackageDigest) !== preview.packageDigest)
    throw Object.assign(new Error('资料包摘要已变化，请重新预览'), { code: 'package_changed' });
  if (options.expectedIndexRevision && String(options.expectedIndexRevision) !== preview.indexRevision)
    throw Object.assign(new Error('资料索引已更新，请重新预览'), { code: 'index_changed' });
  if (preview.counts.rejected && options.acknowledgeRejected !== true)
    throw Object.assign(new Error('资料包有 ' + preview.counts.rejected + ' 条拒绝项；确认后只导入其余条目'),
      { code: 'rejected_unacknowledged', preview });
  const imported = [];
  for (const row of preview.rows) {
    if (row.action === 'rejected' || row.action === 'same') continue;
    const item = row.item || {};
    const result = indexKnowledgeEntry({
      projectKey: preview.projectKey,
      visibility: preview.visibility,
      scope: preview.scope,
      sourceId: row.sourceId,
      sourceKind: item.sourceKind || 'announcement',
      sourceLabel: row.sourceLabel || preview.manifest.publisher,
      sourceUrl: item.sourceUrl || item.url || '',
      title: row.title || row.sourceId,
      text: row.body,
      product: row.product,
      version: row.version,
      applicability: row.applicability,
      sourceDate: row.announcedAt,
      status: 'ready',
      metadata: {
        sources: row.sourceLabel || preview.manifest.publisher,
        license: item.license || preview.manifest.license,
        packageDigest: preview.packageDigest,
        packageVersion: preview.manifest.packageVersion,
        publisher: preview.manifest.publisher,
        withdrawn: row.withdrawn,
        announcement: {
          identifier: row.identifier || row.sourceId,
          source: row.sourceLabel || preview.manifest.publisher,
          sourceUrl: item.sourceUrl || item.url || '',
          publishedAt: row.announcedAt,
          affectedScope: item.affectedScope || item.affected || '',
          fixedVersion: item.fixedVersion || item.fixed || '',
          conditions: item.conditions || item.configuration || '',
          withdrawn: row.withdrawn,
          sourceConflict: row.applicability === 'source-conflict',
          knownExploited: item.knownExploited === true,
          license: item.license || preview.manifest.license,
        },
      },
    }, { home: options.home, dbPath: options.dbPath });
    imported.push(result);
  }
  recordKnowledgePackageImport({
    packageDigest: preview.packageDigest,
    publisher: preview.manifest.publisher,
    packageVersion: preview.manifest.packageVersion,
    generatedAt: preview.manifest.generatedAt,
    scope: preview.scope,
    status: 'imported',
    counts: preview.counts,
  }, { home: options.home, dbPath: options.dbPath });
  return { ok: true, ...preview, imported: imported.length,
    indexRevision: knowledgeIndexStatus(preview.projectKey, {
      home: options.home, dbPath: options.dbPath,
    }).indexRevision };
}

export function knowledgePackageImports(options = {}) {
  return listKnowledgePackageImports(options);
}

export function announcementApplicabilityLabel(value) {
  return ({ applicable: '适用', 'not-applicable': '不适用', unknown: '未知',
    'source-conflict': '来源冲突' })[value] || '未知';
}
