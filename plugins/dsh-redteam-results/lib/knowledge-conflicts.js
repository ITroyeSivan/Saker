const text = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const normalized = value => text(value).normalize('NFKC').toLowerCase();

function parseNumberPart(value) {
  return /^\d+$/.test(String(value || '')) ? Number(value) : null;
}

function parseExactVersion(value) {
  const raw = text(value).replace(/^v/i, '');
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?([-+][0-9A-Za-z.-]+)?$/.exec(raw);
  if (!match) return null;
  const parts = [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
  return { parts, suffix: match[4] || '' };
}

function compareParts(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

function pointVersion(parts) {
  return { lower: parts, lowerInclusive: true, upper: parts, upperInclusive: true };
}

function wildcardVersion(value) {
  const raw = text(value).replace(/^v/i, '');
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(?:x|\*))?$/i.exec(raw);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = match[2] === undefined ? null : Number(match[2]);
  const patch = match[3] === undefined ? null : Number(match[3]);
  if (raw.endsWith('.x') || raw.endsWith('.X') || raw.endsWith('.*')) {
    if (minor === null) return { lower: [major, 0, 0], lowerInclusive: true, upper: [major + 1, 0, 0], upperInclusive: false };
    return { lower: [major, minor, 0], lowerInclusive: true, upper: [major, minor + 1, 0], upperInclusive: false };
  }
  if (minor === null) return { lower: [major, 0, 0], lowerInclusive: true, upper: [major + 1, 0, 0], upperInclusive: false };
  if (patch === null) return { lower: [major, minor, 0], lowerInclusive: true, upper: [major, minor + 1, 0], upperInclusive: false };
  return pointVersion([major, minor, patch]);
}

function parseVersionScope(value) {
  const raw = text(value);
  if (!raw) return null;
  const exact = parseExactVersion(raw);
  if (exact && !exact.suffix) return [pointVersion(exact.parts)];
  if (exact?.suffix) return { unknown: raw };
  const pieces = raw.split(/\s*(?:\|\||,|\s+and\s+)\s*/i).filter(Boolean);
  if (pieces.length > 1) {
    const union = [];
    for (const piece of pieces) {
      const parsed = parseVersionScope(piece);
      if (!parsed || parsed.unknown) return { unknown: raw };
      union.push(...parsed);
    }
    return union;
  }
  const hyphen = /^\s*([vV]?\d+(?:\.\d+){0,2})\s*[-–—]\s*([vV]?\d+(?:\.\d+){0,2})\s*$/.exec(raw);
  if (hyphen) {
    const lower = parseExactVersion(hyphen[1]);
    const upper = parseExactVersion(hyphen[2]);
    if (!lower || !upper) return { unknown: raw };
    return [{ lower: lower.parts, lowerInclusive: true, upper: upper.parts, upperInclusive: true }];
  }
  const comparatorPattern = /(<=|>=|<|>|=)\s*([vV]?\d+(?:\.\d+){0,2}(?:\.(?:x|\*))?)/g;
  const matches = [...raw.matchAll(comparatorPattern)];
  if (matches.length) {
    const rest = raw.replace(comparatorPattern, '').trim();
    if (rest) return { unknown: raw };
    let lower = null;
    let upper = null;
    let lowerInclusive = true;
    let upperInclusive = true;
    for (const match of matches) {
      const operator = match[1];
      const operandRaw = match[2];
      if (operandRaw.endsWith('.x') || operandRaw.endsWith('.*')) {
        if (operator !== '=') return { unknown: raw };
        const range = wildcardVersion(operandRaw);
        if (!range || !range.upper) return { unknown: raw };
        lower = !lower || compareParts(range.lower, lower) > 0 ? range.lower : lower;
        upper = !upper || compareParts(range.upper, upper) < 0 ? range.upper : upper;
        upperInclusive = false;
        continue;
      }
      const parsed = parseExactVersion(operandRaw);
      if (!parsed) return { unknown: raw };
      if (operator === '=') {
        lower = parsed.parts;
        upper = parsed.parts;
        lowerInclusive = true;
        upperInclusive = true;
      } else if (operator === '>=' || operator === '>') {
        if (!lower || compareParts(parsed.parts, lower) >= 0) {
          lower = parsed.parts;
          lowerInclusive = operator === '>=';
        }
      } else if (operator === '<=' || operator === '<') {
        if (!upper || compareParts(parsed.parts, upper) <= 0) {
          upper = parsed.parts;
          upperInclusive = operator === '<=';
        }
      }
    }
    return [{ lower, lowerInclusive, upper, upperInclusive }];
  }
  const wildcard = wildcardVersion(raw);
  if (wildcard) return [wildcard];
  return { unknown: raw };
}

function intervalsOverlap(left, right) {
  if (left.lower && right.upper) {
    const cmp = compareParts(left.lower, right.upper);
    if (cmp > 0 || (cmp === 0 && !(left.lowerInclusive && right.upperInclusive))) return false;
  }
  if (right.lower && left.upper) {
    const cmp = compareParts(right.lower, left.upper);
    if (cmp > 0 || (cmp === 0 && !(right.lowerInclusive && left.upperInclusive))) return false;
  }
  return true;
}

export function versionScopesRelation(leftValue, rightValue) {
  const leftText = normalized(leftValue);
  const rightText = normalized(rightValue);
  if (!leftText || !rightText) return { relation: 'unknown', reason: '版本范围未记录' };
  if (leftText === rightText) return { relation: 'overlap' };
  const left = parseVersionScope(leftValue);
  const right = parseVersionScope(rightValue);
  if (!left || !right || left.unknown || right.unknown) return { relation: 'unknown', reason: '版本范围无法比较' };
  for (const a of left) {
    for (const b of right) {
      if (intervalsOverlap(a, b)) return { relation: 'overlap' };
    }
  }
  return { relation: 'disjoint' };
}

function concreteApplicability(value) {
  return value === 'applicable' || value === 'not-applicable' ? value : '';
}

export function compareKnowledgeClaims(left, right) {
  const leftClaim = concreteApplicability(left.declaredApplicability || left.applicability);
  const rightClaim = concreteApplicability(right.declaredApplicability || right.applicability);
  if (!leftClaim || !rightClaim || leftClaim === rightClaim) return { conflict: false, relation: 'not-opposed' };
  if (left.withdrawn || right.withdrawn || left.declaredConflict || right.declaredConflict) {
    return { conflict: false, relation: 'inactive' };
  }
  const leftIdentifier = normalized(left.identifier);
  const rightIdentifier = normalized(right.identifier);
  if (!leftIdentifier || !rightIdentifier) return { conflict: false, relation: 'pending', note: '公告编号未记录' };
  if (leftIdentifier !== rightIdentifier) return { conflict: false, relation: 'disjoint' };
  const leftProduct = normalized(left.product);
  const rightProduct = normalized(right.product);
  if (!leftProduct || !rightProduct) return { conflict: false, relation: 'pending', note: '产品未记录' };
  if (leftProduct !== rightProduct) return { conflict: false, relation: 'disjoint' };
  const leftChannel = normalized(left.channel);
  const rightChannel = normalized(right.channel);
  if (!leftChannel && !rightChannel) {
    // Both sources omitted a distribution channel. The contradiction stays visible and keeps the unknown-channel note.
  } else if (!leftChannel || !rightChannel) {
    return { conflict: false, relation: 'pending', note: '仅一方记录发行渠道' };
  } else if (leftChannel !== rightChannel) {
    return { conflict: false, relation: 'disjoint' };
  }
  if (normalized(left.conditions) !== normalized(right.conditions)) {
    return { conflict: false, relation: 'disjoint' };
  }
  const version = versionScopesRelation(left.version, right.version);
  if (version.relation === 'disjoint') return { conflict: false, relation: 'disjoint' };
  if (version.relation === 'unknown') return { conflict: false, relation: 'pending', note: version.reason };
  return { conflict: true, relation: 'conflict', channelUnknown: !leftChannel && !rightChannel,
    note: !leftChannel && !rightChannel ? '渠道未知' : '' };
}

export function computeKnowledgeConflictState(rows) {
  const items = rows.map(row => ({
    sourceId: String(row.sourceId || ''),
    identifier: text(row.identifier || row.announcement?.identifier || row.sourceId),
    product: text(row.product),
    version: text(row.version),
    conditions: text(row.conditions),
    channel: text(row.channel ?? row.announcement?.channel ?? row.announcement?.distribution ?? ''),
    withdrawn: row.withdrawn === true || row.announcement?.withdrawn === true,
    declaredConflict: row.declaredConflict === true || row.announcement?.declaredConflict === true,
    declaredApplicability: concreteApplicability(row.declaredApplicability || row.announcement?.declaredApplicability)
      || concreteApplicability(row.applicability) || 'unknown',
    applicability: concreteApplicability(row.applicability) || 'unknown',
  }));
  const conflicts = new Map();
  const notes = new Map();
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      if (!items[i].sourceId || !items[j].sourceId || items[i].sourceId === items[j].sourceId) continue;
      const comparison = compareKnowledgeClaims(items[i], items[j]);
      if (comparison.conflict) {
        if (!conflicts.has(items[i].sourceId)) conflicts.set(items[i].sourceId, new Set());
        if (!conflicts.has(items[j].sourceId)) conflicts.set(items[j].sourceId, new Set());
        conflicts.get(items[i].sourceId).add(items[j].sourceId);
        conflicts.get(items[j].sourceId).add(items[i].sourceId);
        if (comparison.note) {
          for (const id of [items[i].sourceId, items[j].sourceId]) {
            if (!notes.has(id)) notes.set(id, new Set());
            notes.get(id).add(comparison.note);
          }
        }
      } else if (comparison.relation === 'pending' && comparison.note) {
        for (const id of [items[i].sourceId, items[j].sourceId]) {
          if (!notes.has(id)) notes.set(id, new Set());
          notes.get(id).add('待核：' + comparison.note);
        }
      }
    }
  }
  const states = new Map();
  for (const item of items) {
    const members = [...(conflicts.get(item.sourceId) || [])].sort();
    const effective = item.withdrawn ? 'not-applicable'
      : item.declaredConflict || members.length ? 'source-conflict'
        : item.declaredApplicability;
    states.set(item.sourceId, {
      applicability: effective,
      declaredApplicability: item.declaredApplicability,
      sourceConflict: effective === 'source-conflict',
      conflictWith: members,
      note: [...(notes.get(item.sourceId) || [])].join('；'),
    });
  }
  return states;
}

export { normalized as normalizeConflictText };
