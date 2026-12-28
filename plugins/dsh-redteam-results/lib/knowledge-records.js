import { createHash } from 'node:crypto';
import { applyKnowledgeWithdrawal } from './knowledge-lifecycle.js';

export const KNOWLEDGE_PROJECTION_VERSION = 2;
export const KNOWLEDGE_FIELD_LIMITS = Object.freeze({
  projectKey: 512,
  sourceId: 256,
  sourceKind: 64,
  sourceLabel: 160,
  sourceUrl: 4096,
  title: 240,
  product: 256,
  version: 256,
  sourceDate: 64,
  status: 32,
});

const sha = value => createHash('sha256').update(value).digest('hex');
const text = value => String(value ?? '').trim();
const bool = value => value === true || value === 'true' || value === 1 || value === '1';

export function normalizeKnowledgeEntryText(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
}

export function normalizeKnowledgeDate(value, options = {}) {
  const raw = text(value);
  if (!raw) return '';
  const invalid = () => {
    if (options && options.strict === true) {
      throw fieldError('sourceDate', '发布日期无效：' + raw.slice(0, 80));
    }
    return '';
  };
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const parsed = new Date(raw + 'T00:00:00.000Z');
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === raw ? raw : invalid();
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(raw)) {
    const parsed = new Date(raw);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : invalid();
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/.test(raw)) {
    return Number.isFinite(new Date(raw).getTime()) ? raw : invalid();
  }
  const parsed = new Date(raw);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : invalid();
}

function fieldError(field, message) {
  return Object.assign(new Error(message || (field + ' 无效')), { code: 'invalid_field', field });
}

function limited(value, field, fallback = '') {
  const raw = value === undefined || value === null ? fallback : String(value).trim();
  const limit = KNOWLEDGE_FIELD_LIMITS[field];
  if (limit && raw.length > limit) {
    throw Object.assign(new Error(field + ' 超过允许长度 ' + limit), {
      code: 'field_too_long', field, limit, actual: raw.length,
    });
  }
  return raw;
}

function parseMetadata(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw Object.assign(new Error('资料元数据不是有效对象'), { code: 'metadata_invalid' });
  }
}

function finiteJson(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw Object.assign(new Error('元数据包含非有限数'), { code: 'metadata_invalid' });
    return value;
  }
  if (typeof value === 'bigint') return value.toString();
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (seen.has(value)) throw Object.assign(new Error('元数据包含循环引用'), { code: 'metadata_invalid' });
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => finiteJson(item, seen)).filter(item => item !== undefined);
    if (typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).sort()) {
        const next = finiteJson(value[key], seen);
        if (next !== undefined) out[key] = next;
      }
      return out;
    }
    return undefined;
  } finally {
    seen.delete(value);
  }
}

function canonicalValue(value) {
  const clean = finiteJson(value);
  if (clean === undefined) return null;
  if (Array.isArray(clean)) return clean.map(canonicalValue);
  if (clean && typeof clean === 'object') {
    const out = {};
    for (const key of Object.keys(clean).sort()) out[key] = canonicalValue(clean[key]);
    return out;
  }
  return clean;
}

function firstText(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
  }
  return '';
}

function concreteApplicability(value, fallback = 'unknown') {
  const raw = text(value);
  if (raw === 'applicable' || raw === '适用') return 'applicable';
  if (raw === 'not-applicable' || raw === '不适用') return 'not-applicable';
  if (raw === 'unknown' || raw === '未知') return 'unknown';
  return fallback;
}

function deleteKnown(target, keys) {
  for (const key of keys) delete target[key];
}

const ANNOUNCEMENT_DERIVED = ['sourceConflict', 'conflictNote', 'comparisonNote', 'conflictWith'];
const ANNOUNCEMENT_CANONICAL = [
  'identifier', 'source', 'sourceUrl', 'channel', 'distribution', 'publishedAt', 'affectedScope',
  'fixedVersion', 'conditions', 'withdrawn', 'declaredApplicability', 'declaredConflict',
  'knownExploited', 'license',
];

function semanticMetadata(metadata, sourceLabel) {
  const copy = finiteJson(metadata);
  const out = copy && typeof copy === 'object' && !Array.isArray(copy) ? copy : {};
  deleteKnown(out, [
    'packageDigest', 'packageVersion', 'importedAt', 'updatedAt', 'batchId', 'revision', 'location',
    'declaredApplicability', 'declaredConflict', 'knownExploited', 'publisher', 'license',
    'identifier', 'sourceUrl', 'channel', 'conditions', 'affectedScope', 'fixedVersion',
    'publishedAt', 'withdrawn', 'sourceDate',
  ]);
  if (String(out.sources ?? '').trim() === sourceLabel) delete out.sources;
  if (out.announcement && typeof out.announcement === 'object' && !Array.isArray(out.announcement)) {
    const announcement = { ...out.announcement };
    deleteKnown(announcement, [...ANNOUNCEMENT_DERIVED, ...ANNOUNCEMENT_CANONICAL]);
    if (Object.keys(announcement).length) out.announcement = announcement;
    else delete out.announcement;
  }
  return canonicalValue(out);
}

export function normalizeKnowledgeRecord(input = {}) {
  if (!input || typeof input !== 'object') throw fieldError('record', '资料记录必须是对象');
  let metadata = parseMetadata(input.metadata);
  const announcement = metadata.announcement && typeof metadata.announcement === 'object'
    && !Array.isArray(metadata.announcement) ? metadata.announcement : {};
  const projectKey = limited(input.projectKey, 'projectKey', '');
  if (!projectKey) throw fieldError('projectKey', '缺少项目范围');
  const sourceId = limited(input.sourceId, 'sourceId', '');
  if (!sourceId) throw fieldError('sourceId', '缺少来源 ID');
  const visibility = input.visibility === 'global' ? 'global' : 'project';
  if (typeof input.title === 'string' && input.title.trim() === ''
    && (input.title !== undefined && input.title !== null)) {
    throw fieldError('title', '标题不能为空');
  }
  const title = limited(input.title === undefined || input.title === null
    ? sourceId : input.title, 'title');
  if (!title) throw fieldError('title', '缺少标题');
  const sourceKind = limited(firstText(input.sourceKind, announcement.kind, 'local'), 'sourceKind');
  const sourceLabel = limited(firstText(input.sourceLabel, announcement.source, '内部资料'), 'sourceLabel');
  const sourceUrl = limited(firstText(input.sourceUrl, announcement.sourceUrl), 'sourceUrl', '');
  const product = limited(input.product, 'product', '');
  const version = limited(input.version, 'version', '');
  const status = limited(firstText(input.status, 'ready'), 'status');
  const sourceDate = normalizeKnowledgeDate(firstText(
    input.sourceDate, input.announcedAt, announcement.publishedAt, metadata.publishedAt,
  ), { strict: true });
  if (sourceDate.length > KNOWLEDGE_FIELD_LIMITS.sourceDate) throw fieldError('sourceDate', '发布日期过长');
  const rawText = input.text !== undefined ? input.text : input.body;
  const hasText = rawText !== undefined && rawText !== null;
  const textValue = hasText ? normalizeKnowledgeEntryText(rawText) : '';
  if (!hasText && !/^[a-f0-9]{64}$/i.test(String(input.digest || ''))) {
    throw fieldError('text', '缺少正文或正文摘要');
  }
  if (!textValue.trim() && status !== 'empty' && hasText) throw fieldError('text', '资料正文为空');
  const contentDigest = hasText ? sha(Buffer.from(textValue, 'utf8')) : String(input.digest).toLowerCase();
  const hasInputWithdrawal = Object.prototype.hasOwnProperty.call(input, 'withdrawn');
  const lifecycleMetadata = metadata.lifecycle && typeof metadata.lifecycle === 'object'
    && !Array.isArray(metadata.lifecycle) ? metadata.lifecycle : {};
  const hasWithdrawalState = hasInputWithdrawal
    || Object.prototype.hasOwnProperty.call(metadata, 'withdrawn')
    || Object.prototype.hasOwnProperty.call(announcement, 'withdrawn')
    || Object.prototype.hasOwnProperty.call(lifecycleMetadata, 'withdrawn');
  const withdrawn = hasInputWithdrawal
    ? bool(input.withdrawn)
    : (bool(metadata.withdrawn) || bool(announcement.withdrawn) || bool(lifecycleMetadata.withdrawn));
  if (hasWithdrawalState) metadata = applyKnowledgeWithdrawal(metadata, withdrawn);
  const declaredConflict = bool(input.declaredConflict) || bool(announcement.declaredConflict);
  const declarationSource = input.declaredApplicability
    ?? announcement.declaredApplicability
    ?? (input.applicability !== 'source-conflict' ? input.applicability : undefined)
    ?? metadata.applicability;
  const declaredApplicability = concreteApplicability(declarationSource);
  const declaration = canonicalValue({
    identifier: firstText(announcement.identifier, metadata.identifier, input.identifier, sourceId),
    source: sourceLabel,
    sourceUrl,
    channel: firstText(announcement.channel, announcement.distribution, metadata.channel, input.channel),
    conditions: firstText(announcement.conditions, metadata.conditions, input.conditions),
    affectedScope: firstText(announcement.affectedScope, metadata.affectedScope, input.affectedScope),
    fixedVersion: firstText(announcement.fixedVersion, metadata.fixedVersion, input.fixedVersion),
    publishedAt: sourceDate,
    withdrawn,
    declaredApplicability,
    declaredConflict,
    knownExploited: bool(announcement.knownExploited) || bool(input.knownExploited),
    license: firstText(announcement.license, metadata.license, input.license),
    publisher: firstText(metadata.publisher, input.publisher),
  });
  const extras = semanticMetadata(metadata, sourceLabel);
  const legacyUnverified = !metadata.announcement && !metadata.legacyProjectionVerified
    && (declaredApplicability !== 'unknown' || withdrawn || !!metadata.conditions || !!metadata.sources
      || !!input.applicability || !!input.withdrawn);
  const record = {
    projectKey, visibility, sourceId, sourceKind, sourceLabel, sourceUrl, title, product, version, sourceDate,
    status, text: textValue, contentDigest, metadata, withdrawn, declaredApplicability, declaredConflict,
    hidden: bool(input.hidden),
  };
  record.projection = {
    version: KNOWLEDGE_PROJECTION_VERSION,
    contentDigest,
    identity: {
      projectKey, visibility, sourceId, sourceKind, sourceLabel, sourceUrl, title, product, version,
      sourceDate, status, hidden: bool(input.hidden),
    },
    declaration,
    extras,
    legacyUnverified,
  };
  record.semanticHash = hashProjection(record.projection);
  record.legacyUnverified = legacyUnverified;
  return record;
}

function hashProjection(projection) {
  const stable = { ...projection };
  delete stable.legacyUnverified;
  return sha(Buffer.from(JSON.stringify(stable), 'utf8'));
}

export function semanticProjection(record) {
  if (record && record.projection && record.projection.version === KNOWLEDGE_PROJECTION_VERSION) {
    return record.projection;
  }
  if (record && record.version === KNOWLEDGE_PROJECTION_VERSION
    && record.identity && record.declaration) {
    return record;
  }
  return normalizeKnowledgeRecord(record).projection;
}

export function semanticHash(recordOrProjection) {
  if (recordOrProjection && recordOrProjection.projection
    && recordOrProjection.projection.version === KNOWLEDGE_PROJECTION_VERSION) {
    return recordOrProjection.semanticHash;
  }
  if (recordOrProjection && recordOrProjection.version === KNOWLEDGE_PROJECTION_VERSION
    && recordOrProjection.identity && recordOrProjection.declaration) {
    return hashProjection(recordOrProjection);
  }
  return semanticHash(semanticProjection(recordOrProjection));
}

function changedFields(left, right) {
  const changed = [];
  for (const key of ['projectKey', 'visibility', 'sourceId', 'sourceKind', 'sourceLabel', 'sourceUrl',
    'title', 'product', 'version', 'sourceDate', 'status', 'hidden']) {
    if (left.identity[key] !== right.identity[key]) changed.push(key);
  }
  if (left.contentDigest !== right.contentDigest) changed.push('content');
  for (const key of Object.keys(left.declaration)) {
    if (JSON.stringify(left.declaration[key]) !== JSON.stringify(right.declaration[key])) {
      changed.push('declaration.' + key);
    }
  }
  if (JSON.stringify(left.extras) !== JSON.stringify(right.extras)) changed.push('metadata');
  return changed;
}

export function compareKnowledgeRecords(existing, incoming) {
  const left = semanticProjection(existing);
  const right = semanticProjection(incoming);
  const leftHash = semanticHash(left);
  const rightHash = semanticHash(right);
  const changed = changedFields(left, right);
  return {
    equivalent: leftHash === rightHash,
    changed: changed.length > 0,
    changedFields: changed,
    leftHash,
    rightHash,
    left,
    right,
    legacyUnverified: !!(left.legacyUnverified || right.legacyUnverified),
  };
}

