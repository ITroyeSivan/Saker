// V2 06 reverse checks. Each mutation runs in an isolated copy under _ref/tmp;
// production files are never edited for a reverse test.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { verifyReleaseEvidenceBinding } from './lib/release-evidence-binding.mjs';

const repo = path.resolve(import.meta.dirname, '..');
const workspace = path.resolve(repo, '..');
const design = path.join(workspace, 'docs', 'reports', '02-体检与评估', 'Saker-0.9.99-最终复核', '设计定稿V2');
const checkOnly = process.argv.includes('--check');
const evidenceDir = process.env.SAKER_V2_EVIDENCE_DIR
  ? path.resolve(process.env.SAKER_V2_EVIDENCE_DIR)
  : path.join(workspace, 'docs', 'reports', '02-体检与评估', 'Saker-0.9.107-放行审查', '终审执行结果-20261216');
const casesRoot = path.join(workspace, '_ref', 'tmp', 'v2-reverse-cases');
fs.rmSync(casesRoot, { recursive: true, force: true });
fs.mkdirSync(path.join(casesRoot, '_ref', 'tmp'), { recursive: true });

const personalPaths = [
  ['<USERPROFILE>', process.env.USERPROFILE],
  ['<CASES>', casesRoot],
  ['<DESIGN>', design],
  ['<DELIVERY>', evidenceDir],
  ['<REPO>', repo],
  ['<WORKSPACE>', workspace],
].filter(([, value]) => value).flatMap(([placeholder, value]) => [
  [placeholder, value],
  [placeholder, value.replaceAll('\\', '/')],
  [placeholder, pathToFileURL(value).href],
]).sort((left, right) => right[1].length - left[1].length);

function sanitizeEvidenceText(value) {
  let text = String(value ?? '');
  for (const [placeholder, personalPath] of personalPaths) text = text.split(personalPath).join(placeholder);
  text = text.replace(/file:\/\/\/[^)\s"']+/gi, '<CASES>');
  return text;
}

const node = process.execPath;
const python = process.env.SAKER_PYTHON || 'python';
const results = [];
const TARGETS = {
  F01: /"pass":\s*false|actualTitle.*Alpha/,
  F02: /"ok":\s*false/,
  F03: /"ok":\s*false/,
  F04: /FAIL P12/,
  F05: /"ok":\s*false/,
  F06: /"id":\s*"H04",\s*"ok":\s*false/,
  F07: /FAIL P8/,
  F08: /AssertionError/,
  F09: /AssertionError/,
  F10: /analysis-method checks failed|AssertionError/,
  F11: /workbench home UI checks failed|AssertionError/,
  F12: /AssertionError/,
  F13: /FAIL P13/,
  F14: /FAIL P16/,
  F15: /FAIL duplicate suite registration launches zero suites/,
  F16: /knowledge package checks failed|AssertionError/,
  F17: /归档摘要|archive/i,
  F18: /AssertionError/,
};

function copyRepo(caseId) {
  const caseRoot = path.join(casesRoot, caseId);
  const caseRepo = path.join(caseRoot, 'saker(github)');
  fs.mkdirSync(path.join(caseRoot, '_ref', 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(caseRepo, 'plugins'), { recursive: true });
  for (const name of ['scripts', 'src', 'shared', 'lib', 'preset']) {
    if (!fs.existsSync(path.join(repo, name))) continue;
    fs.cpSync(path.join(repo, name), path.join(caseRepo, name), { recursive: true });
  }
  for (const name of ['package.json', 'cordis.patch.yml', 'README.md']) {
    if (fs.existsSync(path.join(repo, name))) fs.copyFileSync(path.join(repo, name), path.join(caseRepo, name));
  }
  for (const name of ['dsh-redteam-results', 'dsh-mode-group']) {
    fs.cpSync(path.join(repo, 'plugins', name), path.join(caseRepo, 'plugins', name), {
      recursive: true,
      filter: source => !/[\\/]node_modules([\\/]|$)/.test(source) && !source.endsWith('.tgz'),
    });
  }
  return { caseRoot, caseRepo };
}

function run(command, args, cwd, extraEnv = {}) {
  const tmp = path.join(cwd, '..', '_ref', 'tmp');
  if (fs.existsSync(path.join(cwd, '_ref', 'tmp'))) fs.mkdirSync(path.join(cwd, '_ref', 'tmp'), { recursive: true });
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      TEMP: tmp, TMP: tmp, TMPDIR: tmp, SAKER_TMP_ROOT: tmp,
      ...extraEnv,
    },
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function mutate(caseRepo, relative, search, replacement) {
  const file = path.join(caseRepo, relative);
  const before = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  fs.writeFileSync(file, before);
  if (!before.includes(search)) throw new Error('mutation anchor missing in ' + relative);
  fs.writeFileSync(file, before.replace(search, replacement));
}

function runRepoTest(caseRepo, test, stub = true) {
  const args = stub ? ['--import', './scripts/test-stub-register.mjs', test] : [test];
  return run(node, args, caseRepo);
}

function runDesignScript(caseRoot, file) {
  return run(node, [path.join(design, file)], caseRoot);
}

function record(id, title, mutation, fixed, mutated) {
  const combined = `${mutated.stdout || ''}\n${mutated.stderr || ''}`;
  const loadFailure = /ERR_MODULE_NOT_FOUND|Cannot find package|SyntaxError:/.test(combined);
  const target = TARGETS[id];
  const targetMatch = target?.exec(combined);
  const targetHit = !target || Boolean(targetMatch);
  const passed = fixed.status === 0 && mutated.status !== 0 && !loadFailure && targetHit;
  const mutatedEvidence = targetMatch
    ? combined.slice(Math.max(0, targetMatch.index - 180), Math.min(combined.length, targetMatch.index + targetMatch[0].length + 420)).trim()
    : combined.trim();
  results.push({
    id, title, mutation,
    fixed: { status: fixed.status === 0 ? 'PASS' : 'FAIL', exit: fixed.status, tail: sanitizeEvidenceText((fixed.stdout + fixed.stderr).trim()).slice(-600) },
    mutated: { status: mutated.status !== 0 ? (loadFailure ? 'INVALID_LOAD_FAILURE' : (targetHit ? 'DETECTED' : 'WRONG_FAILURE')) : 'MISSED', exit: mutated.status,
      tail: sanitizeEvidenceText(mutatedEvidence).slice(-800) },
    passed,
  });
  console.log(`${passed ? 'ok  ' : 'FAIL'} ${id} ${title} · fixed=${fixed.status} mutated=${mutated.status}`);
}

// F01 preview projection drops title
{
  const fixed = runDesignScript(workspace, '资料包标题反例.mjs');
  const copy = copyRepo('F01');
  mutate(copy.caseRepo, 'plugins/dsh-redteam-results/lib/knowledge-records.js',
    "  const stable = { ...projection };\n  delete stable.legacyUnverified;",
    "  const stable = JSON.parse(JSON.stringify(projection));\n  delete stable.legacyUnverified;\n  if (stable.identity) stable.identity.title = '';");
  const mutated = runDesignScript(copy.caseRoot, '资料包标题反例.mjs');
  record('F01', '预览投影去掉标题', 'knowledge-records.js semantic hash ignores identity.title', fixed, mutated);
}

// F02 write compare ignores all non-body fields
{
  const fixed = runDesignScript(workspace, '资料字段反例.mjs');
  const copy = copyRepo('F02');
  mutate(copy.caseRepo, 'plugins/dsh-redteam-results/lib/knowledge-records.js',
    "  const stable = { ...projection };\n  delete stable.legacyUnverified;",
    "  const stable = { version: projection.version, contentDigest: projection.contentDigest, extras: projection.extras };\n  delete stable.legacyUnverified;");
  const mutated = runDesignScript(copy.caseRoot, '资料字段反例.mjs');
  record('F02', '写入仅比较正文和 metadata', 'knowledge-records.js hash ignores identity/declaration fields', fixed, mutated);
}

// F03 rollback trusts old physical revision
{
  const fixed = runDesignScript(workspace, '批次边界反例.mjs');
  const copy = copyRepo('F03');
  mutate(copy.caseRepo, 'plugins/dsh-redteam-results/lib/knowledge-packages.js',
    'active = effectiveSeq === Number(lookup.event.seq);',
    'active = Number(current.revision) === Number(entry.postRevision);');
  const mutated = runDesignScript(copy.caseRoot, '批次边界反例.mjs');
  record('F03', '回退只认旧物理 revision', 'rollback active check uses revision only', fixed, mutated);
}

// F04 rollback trusts matching bytes instead of event chain
{
  const copy = copyRepo('F04');
  const fixed = runRepoTest(repo, 'scripts/test-knowledge-v2-final.mjs');
  mutate(copy.caseRepo, 'plugins/dsh-redteam-results/lib/knowledge-packages.js',
    'active = effectiveSeq === Number(lookup.event.seq);',
    "active = !!entry.postDigest && current.digest === entry.postDigest;");
  const mutated = runRepoTest(copy.caseRepo, 'scripts/test-knowledge-v2-final.mjs');
  record('F04', '回退只认内容摘要', 'rollback active check uses digest only', fixed, mutated);
}

// F05 import history ignores scope
{
  const fixed = runDesignScript(workspace, '批次边界反例.mjs');
  const copy = copyRepo('F05');
  mutate(copy.caseRepo, 'plugins/dsh-redteam-results/lib/knowledge-index.js',
    "if (visibility) { clauses.push('visibility=?'); values.push(visibility); }",
    'if (false) { clauses.push("visibility=?"); values.push(visibility); }');
  const mutated = runDesignScript(copy.caseRoot, '批次边界反例.mjs');
  record('F05', '历史按全局摘要唯一或先取前 5 再过滤', 'listKnowledgePackageImports ignores visibility', fixed, mutated);
}

// F06 resume only searches recent 50 batches
{
  const fixed = runDesignScript(workspace, '批次边界反例.mjs');
  const copy = copyRepo('F06');
  mutate(copy.caseRepo, 'plugins/dsh-redteam-results/lib/knowledge-index.js',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_package_active',
    'CREATE INDEX IF NOT EXISTS idx_knowledge_package_active');
  mutate(copy.caseRepo, 'plugins/dsh-redteam-results/lib/knowledge-index.js',
    "WHERE project_key=? AND visibility=? AND package_digest=? AND state IN ('in_progress','incomplete')\n      ORDER BY created_at ASC, batch_id ASC`).all(projectKey, visibility, String(packageDigest || ''));",
    "WHERE project_key=? AND visibility=?\n      ORDER BY created_at DESC, batch_id DESC LIMIT 50`).all(projectKey, visibility)\n      .filter(row => String(row.package_digest || '') === String(packageDigest || '') && ['in_progress','incomplete'].includes(row.state));");
  const mutated = runDesignScript(copy.caseRoot, '批次边界反例.mjs');
  record('F06', '续传只从最近 50 批查找', 'findResumableKnowledgePackageBatch caps recent 50', fixed, mutated);
}

// F07 pagination stops after first page
{
  const copy = copyRepo('F07');
  const fixed = runRepoTest(repo, 'scripts/test-knowledge-v2-final.mjs');
  mutate(copy.caseRepo, 'plugins/dsh-redteam-results/lib/knowledge-index.js',
    'const nextCursor = hasMore && last',
    'const nextCursor = false && hasMore && last');
  const mutated = runRepoTest(copy.caseRepo, 'scripts/test-knowledge-v2-final.mjs');
  record('F07', '只返回首页或以单字段排序', 'batch pagination never emits nextCursor', fixed, mutated);
}

// F08 UI trusts command success without independent readback
{
  const fixed = runRepoTest(repo, 'scripts/test-mode-group-state.mjs', false);
  const copy = copyRepo('F08');
  const file = path.join(copy.caseRepo, 'plugins/dsh-mode-group/lib/client.js');
  const before = fs.readFileSync(file, 'utf8');
  const next = before.replace(/if \(!readBack\.methodLoaded[\s\S]*?choiceMatches\) \{/, 'if (false) {');
  if (next === before) throw new Error('F08 mutation anchor missing');
  fs.writeFileSync(file, next);
  const mutated = runRepoTest(copy.caseRepo, 'scripts/test-mode-group-state.mjs', false);
  record('F08', '选择 UI 只看成功响应不回读', 'mode-group readback guard disabled', fixed, mutated);
}

// F09 old response only checks session id
{
  const fixed = runRepoTest(repo, 'scripts/test-mode-group-state.mjs', false);
  const copy = copyRepo('F09');
  mutate(copy.caseRepo, 'plugins/dsh-mode-group/lib/client.js',
    'methodGeneration += 1;\n\t\t\tselectGeneration += 1;',
    '/* session-change generation bump disabled */');
  const mutated = runRepoTest(copy.caseRepo, 'scripts/test-mode-group-state.mjs', false);
  record('F09', '旧回包只比较会话 ID', 'session-change generation bump disabled', fixed, mutated);
}

// F10 selected day mixes global settlement data
{
  const copy = copyRepo('F10');
  const fixed = runRepoTest(repo, 'scripts/test-analysis-methods.mjs');
  mutate(copy.caseRepo, 'plugins/dsh-redteam-results/lib/workbench.js',
    'for (const day of days) {\n    day.available = day.settledCalls > 0',
    'for (const day of days) {\n    day.settledCalls = settledUsageCount;\n    day.totalTokens = totals.totalTokens;\n    day.available = day.settledCalls > 0');
  const mutated = runRepoTest(copy.caseRepo, 'scripts/test-analysis-methods.mjs');
  record('F10', '切日后混用全局结算数据', 'dashboard day rows copy global settled data', fixed, mutated);
}

// F11 cumulative billing shown as single-request capacity
{
  const copy = copyRepo('F11');
  const fixed = runRepoTest(repo, 'scripts/test-workbench-home-ui.mjs');
  mutate(copy.caseRepo, 'src/client/index.js',
    'h("span", null, "单次上下文"), h("strong", null, contextView.capacityText),',
    'h("span", null, "单次上下文"), h("strong", null, "累计 " + fmt(token.totals && token.totals.totalTokens)),');
  const mutated = runRepoTest(copy.caseRepo, 'scripts/test-workbench-home-ui.mjs');
  record('F11', '把累计结算当单次容量', 'context row prints cumulative tokens', fixed, mutated);
}

// F12 retain target equal to threshold treated as valid
{
  const asar = path.join(workspace, '_ref', 'tmp', 'dsh-0.3.0-rc.2', 'resources', 'app.asar');
  const original = fs.readFileSync(path.join(design, '预算临界复核.py'), 'utf8');
  const fixedFile = path.join(casesRoot, 'F12-fixed.py');
  const badFile = path.join(casesRoot, 'F12-bad.py');
  const loadable = original.replace("((pathlib.Path(__file__).resolve().parents[5]/'_ref/dsh-src-0.3.0-rc.1/DeepSeekHarness')/'resources/app.asar')", `pathlib.Path(${JSON.stringify(asar.replaceAll('\\', '/'))})`);
  fs.writeFileSync(fixedFile, loadable);
  fs.writeFileSync(badFile, loadable.replace('limit>tail', 'limit>=tail'));
  const fixed = run(python, ['-X', 'utf8', fixedFile], path.join(casesRoot, '_ref', 'tmp'));
  const mutated = run(python, ['-X', 'utf8', badFile], path.join(casesRoot, '_ref', 'tmp'));
  record('F12', '把保留量等于阈值判有效', 'budget assertion uses limit >= tail', fixed, mutated);
}

// F13 withdrawn material and missing attachment pages treated as valid
{
  const fixed = runRepoTest(repo, 'scripts/test-knowledge-v2-final.mjs');
  const withdrawnCopy = copyRepo('F13-withdrawn');
  mutate(withdrawnCopy.caseRepo, 'plugins/dsh-redteam-results/lib/knowledge-packages.js',
    "const withdrawn = item.withdrawn === true || item.withdrawn === 'true';",
    'const withdrawn = false;');
  const withdrawnMutated = runRepoTest(withdrawnCopy.caseRepo, 'scripts/test-knowledge-v2-final.mjs');
  const missingCopy = copyRepo('F13-missing-pages');
  mutate(missingCopy.caseRepo, 'plugins/dsh-redteam-results/lib/knowledge-records.js',
    '  const metadata = parseMetadata(input.metadata);',
    "  const metadata = parseMetadata(input.metadata);\n  if (metadata.packageFields && metadata.packageFields.item) delete metadata.packageFields.item.missingPages;");
  const missingMutated = runRepoTest(missingCopy.caseRepo, 'scripts/test-knowledge-v2-final.mjs');
  const combined = `${withdrawnMutated.stdout}\n${withdrawnMutated.stderr}\n--- missing pages ---\n${missingMutated.stdout}\n${missingMutated.stderr}`;
  const loadFailure = /ERR_MODULE_NOT_FOUND|Cannot find package|SyntaxError:/.test(combined);
  const detected = withdrawnMutated.status !== 0 && missingMutated.status !== 0
    && !loadFailure && TARGETS.F13.test(combined);
  const evidenceText = sanitizeEvidenceText(combined);
  const targetMatch = TARGETS.F13.exec(evidenceText);
  const snippet = targetMatch
    ? evidenceText.slice(Math.max(0, targetMatch.index - 120), targetMatch.index + 800).trim()
    : evidenceText.slice(-1200).trim();
  const mutated = {
    status: detected ? 'DETECTED' : 'MISSED',
    exit: detected ? 1 : 0,
    stdout: detected ? snippet : '',
    stderr: detected ? '' : snippet,
  };
  record('F13', '把缺页和撤回材料当有效', 'ignore withdrawn flag and drop missingPages metadata', fixed, mutated);
}

// F14 removing a core paragraph is ignored
{
  const copy = copyRepo('F14');
  const fixed = runRepoTest(repo, 'scripts/test-knowledge-v2-final.mjs');
  mutate(copy.caseRepo, 'plugins/dsh-redteam-results/lib/knowledge-records.js',
    'record.projection = {\n    version: KNOWLEDGE_PROJECTION_VERSION,\n    contentDigest,',
    "record.projection = {\n    version: KNOWLEDGE_PROJECTION_VERSION,\n    contentDigest: 'constant',");
  const mutated = runRepoTest(copy.caseRepo, 'scripts/test-knowledge-v2-final.mjs');
  record('F14', '删掉一段核心正文但 ID 和条数不变', 'semantic projection content digest constant', fixed, mutated);
}

// F15 suite inventory duplicate/missing/empty
{
  const fixed = runRepoTest(repo, 'scripts/test-suite-preflight.mjs', false);
  const copy = copyRepo('F15');
  mutate(copy.caseRepo, 'scripts/lib/suite-plan.mjs',
    'if (blockers > 0) {', 'if (false) {');
  const mutated = runRepoTest(copy.caseRepo, 'scripts/test-suite-preflight.mjs', false);
  record('F15', '删注册项或重复 suite，脚本输出空成功', 'suite preflight disabled before launch', fixed, mutated);
}

// F16 UI says rolled back without persistence
{
  const copy = copyRepo('F16');
  const fixed = runRepoTest(repo, 'scripts/test-knowledge-packages.mjs');
  mutate(copy.caseRepo, 'plugins/dsh-redteam-results/lib/knowledge-packages.js',
    "    const operationId = String(options.operationId || '');\n    const scopeKey =",
    "    const operationId = String(options.operationId || '');\n    if (!options.__skipFake) return { ok: true, batchId: batch.batchId, state: 'rolled_back', outcome: 'complete', restored: 0, removed: 1, unchanged: 0, blocked: 0, included: 1, conflicts: [], items: [], replayed: false, operationId };\n    const scopeKey =");
  const mutated = runRepoTest(copy.caseRepo, 'scripts/test-knowledge-packages.mjs');
  record('F16', '终端状态只有文字已回退', 'rollback returns fake success without changing documents', fixed, mutated);
}

// F17 candidate summary stale against archive
{
  const finalStatusPath = path.join(evidenceDir, 'FINAL-STATUS.json');
  let fixed;
  try {
    const checked = verifyReleaseEvidenceBinding({ repo, evidenceDir, statusPath: finalStatusPath });
    if (!checked.ok) throw Error(checked.errors.join('; '));
    fixed = { status: 0, stdout: `FINAL-STATUS matches frozen archive and evidence manifest (${checked.details.entryCount} entries)`, stderr: '' };
  } catch (error) {
    fixed = { status: 1, stdout: '', stderr: String(error.message || error) };
  }
  let mutated;
  try {
    const original = JSON.parse(fs.readFileSync(finalStatusPath, 'utf8'));
    const mutations = [
      ['archive digest', { ...original, zipSha256: '0'.repeat(64) }],
      ['acceptance table digest', { ...original, acceptanceTable: { ...original.acceptanceTable, sha256: '0'.repeat(64) } }],
      ['evidence manifest digest', { ...original, evidenceManifest: { ...original.evidenceManifest, sha256: '0'.repeat(64) } }],
    ];
    const outputs = [];
    for (const [label, value] of mutations) {
      const badFile = path.join(casesRoot, `F17-${label.replaceAll(' ', '-')}.json`);
      fs.writeFileSync(badFile, JSON.stringify(value));
      const checked = verifyReleaseEvidenceBinding({ repo, evidenceDir, statusPath: badFile });
      if (checked.ok) {
        mutated = { status: 0, stdout: `binding accepted a changed ${label}`, stderr: '' };
        outputs.length = 0;
        break;
      }
      outputs.push(`${label}: ${checked.errors.join('; ')}`);
    }
    if (!mutated) mutated = { status: 1, stdout: '', stderr: outputs.join('\n') };
  } catch (error) {
    mutated = { status: 1, stdout: '', stderr: String(error.message || error) };
  }
  record('F17', '归档替换后继续沿用旧证据', 'archive, acceptance table, or manifest digest differs from FINAL-STATUS', fixed, mutated);
}

// F18 theme switch / keyboard last item visibility contract
{
  const fixed = runRepoTest(repo, 'scripts/test-mode-group-state.mjs', false);
  const copy = copyRepo('F18');
  mutate(copy.caseRepo, 'plugins/dsh-mode-group/lib/client.js',
    'el.style.maxHeight = Math.max(160, avail) + "px";',
    'el.style.maxHeight = "none";');
  const mutated = runRepoTest(copy.caseRepo, 'scripts/test-mode-group-state.mjs', false);
  record('F18', '切换主题遮挡列表最后一项', 'menu max-height and overflow auto removed', fixed, mutated);
}

const output = {
  schema: 'saker.v2-reverse/1',
  executedAt: new Date().toISOString(),
  total: results.length,
  passed: results.filter(item => item.passed).length,
  note: 'F15 verifies preflight blocks duplicate execution before any suite launches. F17 binds FINAL-STATUS, the frozen archive, acceptance table and evidence manifest digests.',
  results,
};
fs.mkdirSync(path.join(evidenceDir, 'evidence'), { recursive: true });
const resultPath = path.join(evidenceDir, 'evidence', 'V2-REVERSE-RESULTS.json');
if (checkOnly) {
  if (!fs.existsSync(resultPath)) throw new Error('V2-REVERSE-RESULTS.json 缺失，不能只读复核');
  const stored = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  if (stored.total !== output.total || stored.passed !== output.passed || output.passed !== output.total) {
    throw new Error(`只读复核与已存结果不一致：stored=${stored.passed}/${stored.total} current=${output.passed}/${output.total}`);
  }
} else {
  fs.writeFileSync(resultPath, sanitizeEvidenceText(JSON.stringify(output, null, 2)));
}
fs.rmSync(casesRoot, { recursive: true, force: true });
if (output.passed !== output.total) process.exitCode = 1;
console.log(`reverse pairs ${output.passed}/${output.total}`);
