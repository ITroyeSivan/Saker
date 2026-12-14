import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CONFIG_FILES, inspectDesktopBackup } from './desktop-backup.mjs';

const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');

function copyRecordedConfig(backupDirectory, profileDirectory, record) {
  const recorded = new Map((record.files ?? []).map(file => [file.name, file]));
  for (const name of CONFIG_FILES) {
    const target = join(profileDirectory, name);
    const source = recorded.get(name);
    if (!source) {
      rmSync(target, { force: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(backupDirectory, 'profile', name), target);
    if (sha256(target) !== source.sha256) throw new Error(`恢复后的配置摘要不符：${name}`);
  }
}

function verifyRestoredBuild(profileDirectory, previousDependencies) {
  const missing = [], changed = [];
  for (const [name, spec] of Object.entries(previousDependencies ?? {})) {
    if (typeof spec !== 'string' || !spec.startsWith('file:')) continue;
    const artifact = resolve(profileDirectory, spec.slice(5));
    if (!existsSync(artifact) || !statSync(artifact).isFile()) {
      missing.push(name);
      continue;
    }
    const expected = /-([0-9a-f]{64})\.tgz$/i.exec(artifact)?.[1];
    if (expected && sha256(artifact) !== expected.toLowerCase()) changed.push(name);
  }
  if (missing.length) throw new Error(`回退包文件缺失：${missing.join(', ')}`);
  if (changed.length) throw new Error(`回退包摘要不符：${changed.join(', ')}`);
}

function verifyInstalledTree(profileDirectory, previousInstalled = {}) {
  for (const [name, expected] of Object.entries(previousInstalled)) {
    const manifestPath = join(profileDirectory, 'node_modules', name, 'package.json');
    if (!existsSync(manifestPath)) throw new Error(`回退后已安装包缺失：${name}`);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest.version !== expected.version) throw new Error(`回退后已安装包版本不符：${name}`);
    if (sha256(manifestPath) !== expected.sha256) throw new Error(`回退后已安装包清单摘要不符：${name}`);
  }
}

/**
 * Set aside the exact pre-update dependency tree before the official package
 * commands run. Renaming within the profile means the tree is not copied and
 * can be restored byte-for-byte even when the prior packages declare a dsh
 * range that the new runtime itself would reject.
 */
export function prepareDesktopInstallTransaction({ directory, profileName }) {
  const inspection = inspectDesktopBackup(directory);
  if (inspection.problems.length) throw new Error('安装事务快照自检未通过：' + inspection.problems.join('; '));
  const record = inspection.record;
  if ((record.profileName ?? 'desktop') !== profileName) throw new Error('安装事务快照与 profile 不一致');
  const profileDirectory = record.profile;
  const transactionDirectory = join(profileDirectory, '.saker-install-transaction');
  if (existsSync(transactionDirectory)) throw new Error(`发现未完成的安装事务：${transactionDirectory}`);
  const nodeModules = join(profileDirectory, 'node_modules');
  const installed = {};
  for (const name of Object.keys(record.previousDependencies ?? {})) {
    const manifestPath = join(nodeModules, name, 'package.json');
    if (!existsSync(manifestPath)) continue;
    installed[name] = { version: JSON.parse(readFileSync(manifestPath, 'utf8')).version, sha256: sha256(manifestPath) };
  }
  mkdirSync(transactionDirectory);
  const hadNodeModules = existsSync(nodeModules);
  const transaction = {
    schema: 'saker.desktop-install-transaction/1',
    backupDirectory: directory,
    profileName,
    profile: profileDirectory,
    directory: transactionDirectory,
    hadNodeModules,
    previousInstalled: installed,
    createdAt: new Date().toISOString(),
  };
  const recordPath = join(transactionDirectory, 'transaction.json');
  const temporaryRecordPath = recordPath + '.tmp';
  writeFileSync(temporaryRecordPath, JSON.stringify(transaction, null, 2) + '\n');
  renameSync(temporaryRecordPath, recordPath);
  if (hadNodeModules) renameSync(nodeModules, join(transactionDirectory, 'node_modules'));
  return transaction;
}

export function finishDesktopInstallTransaction(transaction) {
  if (transaction?.directory && existsSync(transaction.directory)) rmSync(transaction.directory, { recursive: true, force: true });
}

export function readInterruptedInstallTransaction(home, profileName) {
  const directory = join(home, 'profiles', profileName, '.saker-install-transaction');
  const recordPath = join(directory, 'transaction.json');
  if (!existsSync(directory)) return null;
  if (!existsSync(recordPath)) {
    const profile = join(home, 'profiles', profileName);
    const stashed = existsSync(join(directory, 'node_modules'));
    const current = existsSync(join(profile, 'node_modules'));
    return {
      schema: 'saker.desktop-install-transaction/1',
      profileName,
      profile,
      directory,
      hadNodeModules: stashed || current,
      previousInstalled: {},
      recoveredWithoutRecord: true,
      createdAt: new Date().toISOString(),
    };
  }
  const transaction = JSON.parse(readFileSync(recordPath, 'utf8'));
  transaction.directory ??= directory;
  return transaction;
}

export function recoverInterruptedDesktopInstall({ home, profileName }) {
  const transaction = readInterruptedInstallTransaction(home, profileName);
  if (!transaction) return null;
  if (transaction.profileName !== profileName) throw new Error('未完成事务的 profile 与本次安装不一致');
  if (transaction.recoveredWithoutRecord) {
    if (existsSync(join(transaction.directory, 'node_modules'))) {
      throw new Error('安装事务已有暂存依赖树但缺少恢复记录，请使用升级前备份手工确认');
    }
    finishDesktopInstallTransaction(transaction);
    return { restored: true, via: 'unstarted-transaction', directory: transaction.directory, profile: transaction.profile };
  }
  return rollbackDesktopInstall({ directory: transaction.backupDirectory, profileName, transaction });
}

/**
 * Return one failed package transaction to its pre-install configuration and
 * dependency tree. The backup is verified before anything is written. The
 * official CLI performs the dependency repair; this helper never edits the
 * installed tree itself.
 */
export function rollbackDesktopInstall({ directory, profileName, invoke, transaction }) {
  const inspection = inspectDesktopBackup(directory);
  if (inspection.problems.length) throw new Error('回退快照自检未通过：' + inspection.problems.join('; '));
  const record = inspection.record;
  const expectedProfileName = record.profileName ?? 'desktop';
  if (profileName !== expectedProfileName) throw new Error(`回退快照属于 ${expectedProfileName}，不能用于 ${profileName}`);
  const profileDirectory = record.profile;
  copyRecordedConfig(directory, profileDirectory, record);
  if (transaction) {
    const stashed = join(transaction.directory, 'node_modules');
    const current = join(profileDirectory, 'node_modules');
    if (transaction.hadNodeModules) {
      if (existsSync(stashed)) {
        if (existsSync(current)) {
          // Keep the failed dependency tree on the profile volume. The backup
          // directory may be on another drive; rename() across volumes throws
          // EXDEV and leaves the rollback half-finished.
          const baseFailed = join(profileDirectory, '.saker-install-failed-node_modules');
          let failed = baseFailed;
          if (existsSync(failed)) {
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            failed = baseFailed + '-' + stamp;
            let suffix = 1;
            while (existsSync(failed)) failed = baseFailed + '-' + stamp + '-' + (++suffix);
          }
          renameSync(current, failed);
        }
        renameSync(stashed, current);
      }
      if (!existsSync(current)) throw new Error(`安装事务中没有可恢复的依赖树：${stashed}`);
      verifyInstalledTree(profileDirectory, transaction.previousInstalled);
    } else {
      rmSync(current, { recursive: true, force: true });
      verifyInstalledTree(profileDirectory, {});
    }
    const transactionRecord = join(transaction.directory, 'transaction.json');
    if (existsSync(transactionRecord)) copyFileSync(transactionRecord, join(directory, 'transaction.json'));
    finishDesktopInstallTransaction(transaction);
    verifyRestoredBuild(profileDirectory, record.previousDependencies);
    return {
      restored: true, via: 'stashed-tree', directory, profile: profileDirectory,
      dependencies: Object.keys(record.previousDependencies ?? {}).length, bundles: record.previousBundles ?? [],
    };
  }
  const hadLockfile = (record.files ?? []).some(file => file.name === 'pnpm-lock.yaml');
  let repairError;
  try {
    invoke(['plugin', '--profile', profileName, 'install', hadLockfile ? '--frozen-lockfile' : '--config.lockfile=false']);
  } catch (error) {
    repairError = error;
  }
  // The repair may rewrite formatting even with an unchanged lockfile. Restore
  // the recorded bytes again, then verify both sides of the transaction.
  copyRecordedConfig(directory, profileDirectory, record);
  const manifest = JSON.parse(readFileSync(join(profileDirectory, 'package.json'), 'utf8'));
  const dependencies = JSON.stringify(manifest.dependencies ?? {});
  const expectedDependencies = JSON.stringify(record.previousDependencies ?? {});
  const bundles = JSON.stringify(manifest.dsh?.profile?.bundles ?? []);
  const expectedBundles = JSON.stringify(record.previousBundles ?? []);
  if (dependencies !== expectedDependencies) throw new Error('回退后 profile 依赖与升级前不一致');
  if (bundles !== expectedBundles) throw new Error('回退后已启用 bundle 与升级前不一致');
  verifyRestoredBuild(profileDirectory, record.previousDependencies);
  if (repairError) {
    const error = new Error(`配置已恢复，但官方依赖树修复失败：${repairError.message}`);
    error.cause = repairError;
    throw error;
  }
  return {
    restored: true,
    directory,
    profile: profileDirectory,
    dependencies: Object.keys(record.previousDependencies ?? {}).length,
    bundles: record.previousBundles ?? [],
  };
}
