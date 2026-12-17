import './test-home-isolation.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js';
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js';
import {
  listKnowledgeEntries, saveKnowledgePackageBatch,
} from '../plugins/dsh-redteam-results/lib/knowledge-index.js';

const home = process.env.DSH_HOME;
const store = openStore(path.join(home, 'redteam-results', 'results.db'));
const sha = value => createHash('sha256').update(value).digest('hex');

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuffer = Buffer.from(name);
    const data = Buffer.from(content);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuffer, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuffer);
    offset += local.length + nameBuffer.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function packageBuffer(body, item = {}) {
  const contentPath = 'synthetic/rollback.md';
  return zip([
    ['manifest.json', JSON.stringify({
      formatVersion: 1,
      publisher: 'Saker scope fixture',
      packageVersion: '2026.12.15',
      license: 'Internal test fixture',
      contents: [{
        path: contentPath,
        sha256: sha(Buffer.from(body)),
        sourceId: 'scope:rollback',
        title: 'Scope rollback fixture',
        sourceLabel: 'Saker scope fixture',
        ...item,
      }],
    })],
    [contentPath, body],
  ]);
}

const sessions = new Map([
  ['scope-a', { id: 'scope-a', header: { agentPreset: 'pentest', cwd: 'C:/fixture/scope-a' } }],
  ['scope-b', { id: 'scope-b', header: { agentPreset: 'pentest', cwd: 'C:/fixture/scope-b' } }],
]);
const ctx = {
  sessions: { get: id => sessions.get(id) },
  tools: { guard() {} },
  web: {},
};

let checks = 0;
const ok = label => {
  checks += 1;
  console.log('ok ' + label);
};

try {
  const publicBody = '# Public rollback\n\nPUBLIC_ROLLBACK_MARKER';
  const publicBuffer = packageBuffer(publicBody);
  const publicPreview = await dispatch(ctx, store, 'knowledge.package-preview', {
    sessionId: 'scope-a',
    packageScope: 'public',
    base64: publicBuffer.toString('base64'),
  });
  assert.equal(publicPreview.scope, 'public');
  assert.equal(publicPreview.projectKey, '__public__');
  assert.equal(publicPreview.counts.new, 1);
  const publicImport = await dispatch(ctx, store, 'knowledge.package-import', {
    sessionId: 'scope-a',
    packageScope: 'public',
    base64: publicBuffer.toString('base64'),
    expectedTargetKey: publicPreview.targetKey,
    expectedPackageDigest: publicPreview.packageDigest,
    expectedIndexRevision: publicPreview.indexRevision,
    acknowledgeRejected: false,
  });
  assert.equal(publicImport.imported, 1);
  await assert.rejects(
    dispatch(ctx, store, 'knowledge.package-rollback', {
      sessionId: 'scope-a', scope: 'public', visibility: 'global', batchId: publicImport.batchId,
    }),
    error => error.code === 'preview_required',
  );
  const publicRollbackPreview = await dispatch(ctx, store, 'knowledge.package-rollback-preview', {
    sessionId: 'scope-a',
    scope: 'public',
    visibility: 'global',
    batchId: publicImport.batchId,
  });
  const publicRollback = await dispatch(ctx, store, 'knowledge.package-rollback', {
    sessionId: 'scope-a', scope: 'public', visibility: 'global', batchId: publicImport.batchId,
    previewId: publicRollbackPreview.previewId, operationId: 'scope-public-rollback',
  });
  assert.equal(publicRollback.state, 'rolled_back');
  assert.equal(publicRollback.removed, 1);
  assert.equal(listKnowledgeEntries('__public__', { visibility: 'global' }).rows.length, 0);
  ok('public package imported from a session rolls back through the same session scope');

  const projectBody = '# Project rollback\n\nPROJECT_ROLLBACK_MARKER';
  const projectBuffer = packageBuffer(projectBody, {
    sourceId: 'scope:project-rollback',
    title: 'Project rollback fixture',
  });
  const projectPreview = await dispatch(ctx, store, 'knowledge.package-preview', {
    sessionId: 'scope-a',
    packageScope: 'project',
    base64: projectBuffer.toString('base64'),
  });
  assert.match(projectPreview.projectKey, /^workspace:/);
  assert.equal(projectPreview.visibility, 'project');
  const projectImport = await dispatch(ctx, store, 'knowledge.package-import', {
    sessionId: 'scope-a',
    packageScope: 'project',
    base64: projectBuffer.toString('base64'),
    expectedTargetKey: projectPreview.targetKey,
    expectedPackageDigest: projectPreview.packageDigest,
    expectedIndexRevision: projectPreview.indexRevision,
    acknowledgeRejected: false,
  });
  assert.equal(projectImport.imported, 1);
  await assert.rejects(
    dispatch(ctx, store, 'knowledge.package-rollback', {
      sessionId: 'scope-b',
      scope: 'project',
      visibility: 'project',
      batchId: projectImport.batchId,
    }),
    /不属于当前范围/,
  );
  const projectRollbackPreview = await dispatch(ctx, store, 'knowledge.package-rollback-preview', {
    sessionId: 'scope-a', scope: 'project', visibility: 'project', batchId: projectImport.batchId,
  });
  const projectRollback = await dispatch(ctx, store, 'knowledge.package-rollback', {
    sessionId: 'scope-a',
    scope: 'project',
    visibility: 'project',
    batchId: projectImport.batchId,
    previewId: projectRollbackPreview.previewId,
    operationId: 'scope-project-rollback',
  });
  assert.equal(projectRollback.state, 'rolled_back');
  assert.equal(projectRollback.removed, 1);
  ok('project batch rollback rejects another project and succeeds only in its own project');

  await assert.rejects(
    dispatch(ctx, store, 'knowledge.list', { sessionId: 'scope-a', scope: 'public', visibility: 'project' }),
    error => error.code === 'scope_conflict',
  );
  await assert.rejects(
    dispatch(ctx, store, 'knowledge.package-history', {
      sessionId: 'scope-a', scope: 'project', visibility: 'global',
    }),
    error => error.code === 'scope_conflict',
  );
  await assert.rejects(
    dispatch(ctx, store, 'knowledge.package-preview', {
      packageScope: 'project', visibility: 'global', base64: projectBuffer.toString('base64'),
    }),
    error => error.code === 'scope_conflict',
  );
  await assert.rejects(
    dispatch(ctx, store, 'knowledge.list', { scope: 'project', visibility: 'project' }),
    error => error.code === 'scope_session_required',
  );
  ok('contradictory scope/visibility and sessionless project reads are rejected explicitly');

  const threeScopeBody = '# Three independent scopes\n\nTHREE_SCOPE_SHARED_PACKAGE';
  const threeScopeBuffer = packageBuffer(threeScopeBody, {
    sourceId: 'scope:three-way', title: 'Three scope fixture',
  });
  const importScope = async (sessionId, packageScope) => {
    const preview = await dispatch(ctx, store, 'knowledge.package-preview', {
      sessionId, packageScope, base64: threeScopeBuffer.toString('base64'),
    });
    const imported = await dispatch(ctx, store, 'knowledge.package-import', {
      sessionId, packageScope, base64: threeScopeBuffer.toString('base64'),
      expectedTargetKey: preview.targetKey, expectedPackageDigest: preview.packageDigest,
      expectedIndexRevision: preview.indexRevision,
    });
    return { preview, imported };
  };
  const threePublic = await importScope('scope-a', 'public');
  const threeA = await importScope('scope-a', 'project');
  const threeB = await importScope('scope-b', 'project');
  assert.notEqual(threeA.preview.projectKey, threeB.preview.projectKey);
  assert.equal(new Set([
    threePublic.imported.batchId, threeA.imported.batchId, threeB.imported.batchId,
  ]).size, 3);
  assert.equal(threePublic.imported.imported, 1);
  assert.equal(threeA.imported.imported, 1);
  assert.equal(threeB.imported.imported, 1);
  const digest = threePublic.preview.packageDigest;
  const publicHistory = await dispatch(ctx, store, 'knowledge.package-history', {
    scope: 'public', visibility: 'global',
  });
  const aHistory = await dispatch(ctx, store, 'knowledge.package-history', {
    sessionId: 'scope-a', scope: 'project', visibility: 'project',
  });
  const bHistory = await dispatch(ctx, store, 'knowledge.package-history', {
    sessionId: 'scope-b', scope: 'project', visibility: 'project',
  });
  assert.equal(publicHistory.rows.filter(row => row.packageDigest === digest).length, 1);
  assert.equal(aHistory.rows.filter(row => row.packageDigest === digest).length, 1);
  assert.equal(bHistory.rows.filter(row => row.packageDigest === digest).length, 1);
  assert.equal(publicHistory.rows.some(row => row.projectKey), false);
  assert.equal(aHistory.rows[0].projectKey, threeA.preview.projectKey);
  assert.equal(bHistory.rows[0].projectKey, threeB.preview.projectKey);
  assert.equal(listKnowledgeEntries('__public__', { visibility: 'global' })
    .rows.filter(row => row.sourceId === 'scope:three-way').length, 1);
  assert.equal(listKnowledgeEntries(threeA.preview.projectKey, { visibility: 'project' })
    .rows.filter(row => row.sourceId === 'scope:three-way').length, 1);
  assert.equal(listKnowledgeEntries(threeB.preview.projectKey, { visibility: 'project' })
    .rows.filter(row => row.sourceId === 'scope:three-way').length, 1);
  ok('public, project A and project B keep the same package as three independent records and batches');

  const pagerHome = path.join(home, 'pagination');
  const previousHome = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = pagerHome;
    for (let index = 0; index < 52; index += 1) {
      saveKnowledgePackageBatch({
        batchId: 'scope-page-' + String(index).padStart(4, '0'),
        packageDigest: sha('scope-page-' + index),
        projectKey: '__public__', visibility: 'global', scope: 'public',
        state: index % 2 ? 'completed_with_exceptions' : 'completed',
        total: 1, succeeded: 1, failed: 0, snapshotPath: '',
        createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
        record: { publisher: 'Dispatch pager', packageVersion: '1' },
      });
    }
    const seen = new Set();
    const sizes = [];
    let cursor;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await dispatch(ctx, store, 'knowledge.package-batches', {
        scope: 'public', visibility: 'global', ...(cursor ? { cursor } : {}),
      });
      sizes.push(page.rows.length);
      page.rows.forEach(row => {
        assert.equal(seen.has(row.batchId), false);
        seen.add(row.batchId);
      });
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    assert.deepEqual(sizes, [20, 20, 12]);
    assert.equal(seen.size, 52);
    assert.equal(cursor || '', '');
  } finally {
    process.env.DSH_HOME = previousHome;
  }
  ok('knowledge.package-batches dispatch traverses 52 batches as 20+20+12');
} finally {
  store.close();
  fs.rmSync(home, { recursive: true, force: true });
}

console.log(checks + ' knowledge package scope checks passed');
