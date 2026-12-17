// V2 资料边界反例（设计定稿 V2 的 01/03）：字段投影、包标题、批次隔离与恢复。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const designDir = resolve(root, '..', 'docs', 'reports', '02-体检与评估', 'Saker-0.9.99-最终复核', '设计定稿V2');
const scripts = [
  ['field-projection', '资料字段反例.mjs', 7],
  ['package-title', '资料包标题反例.mjs', 4],
  ['batch-boundary', '批次边界反例.mjs', 10],
];
let failures = 0;
for (const [name, file, expected] of scripts) {
  const full = join(designDir, file);
  if (!existsSync(full)) { console.log(`FAIL ${name}: missing ${full}`); failures += 1; continue; }
  const result = spawnSync(process.execPath, [full], {
    cwd: resolve(root, '..'), encoding: 'utf8', windowsHide: true,
    env: { ...process.env, TEMP: resolve(root, '..', '_ref', 'tmp'), TMP: resolve(root, '..', '_ref', 'tmp'), TMPDIR: resolve(root, '..', '_ref', 'tmp') },
  });
  let rows = [];
  try { rows = JSON.parse((result.stdout || '').trim()); } catch { rows = []; }
  const passed = Array.isArray(rows) && rows.length === expected
    && (name === 'field-projection' ? rows.every(row => row.ok) : rows.every(row => row.pass || row.ok));
  if (!passed || result.status !== 0) {
    console.log(`FAIL ${name}: exit=${result.status} rows=${Array.isArray(rows) ? rows.length : 0}`);
    failures += 1;
  } else {
    console.log(`ok   ${name}: ${expected}/${expected}`);
  }
}
if (failures) process.exitCode = 1;
