import './test-home-isolation.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js';
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js';
import { listKnowledgeEntries } from '../plugins/dsh-redteam-results/lib/knowledge-index.js';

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
  const publicRollback = await dispatch(ctx, store, 'knowledge.package-rollback', {
    sessionId: 'scope-a',
    scope: 'public',
    visibility: 'global',
    batchId: publicImport.batchId,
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
  const projectRollback = await dispatch(ctx, store, 'knowledge.package-rollback', {
    sessionId: 'scope-a',
    scope: 'project',
    visibility: 'project',
    batchId: projectImport.batchId,
  });
  assert.equal(projectRollback.state, 'rolled_back');
  assert.equal(projectRollback.removed, 1);
  ok('project batch rollback rejects another project and succeeds only in its own project');
} finally {
  store.close();
  fs.rmSync(home, { recursive: true, force: true });
}

console.log(checks + ' knowledge package scope checks passed');
