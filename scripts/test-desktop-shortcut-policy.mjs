import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import {
  assertDailyDesktopHome,
  assertPersistentDailyShortcutPaths,
  dailyDesktopHome,
  isTemporaryShortcutPath,
  pathsEqual,
  shouldRefreshDailyShortcut,
} from './lib/desktop-shortcut-policy.mjs';

let failed = 0;
function test(label, fn) { try { fn(); console.log('ok ' + label); } catch (error) { failed++; console.log('FAIL ' + label + ': ' + error.stack); } }

const daily = join(homedir(), '.dsh');

await test('installing into the daily home refreshes the daily shortcut', () => {
  const result = shouldRefreshDailyShortcut({ home: daily, dailyHome: daily });
  assert.equal(result.sameHome, true);
  assert.equal(result.refresh, true);
});

await test('installing into an isolated home must not repoint the daily shortcut', () => {
  const isolated = join(homedir(), '.dsh-iso', 'run-1', 'home');
  const result = shouldRefreshDailyShortcut({ home: isolated, dailyHome: daily });
  assert.equal(result.sameHome, false);
  assert.equal(result.refresh, false, 'an isolated install must leave the daily entry alone');
});

await test('a workspace temp home is refused even when it looks like a DSH home', () => {
  const temp = 'E:\\工作\\WorkBuddy\\WebSec\\dsh\\_ref\\tmp\\saker-effect-iso-1\\home';
  assert.equal(shouldRefreshDailyShortcut({ home: temp, dailyHome: daily }).refresh, false);
});

await test('an explicit flag cannot repoint the physical desktop at an isolated home', () => {
  const isolated = join(homedir(), '.dsh-iso', 'home');
  const result = shouldRefreshDailyShortcut({ home: isolated, dailyHome: daily, override: true });
  assert.equal(result.refresh, false);
  assert.equal(result.overrideIgnored, true);
  assert.equal(shouldRefreshDailyShortcut({ home: isolated, dailyHome: daily, override: 'yes' }).refresh, false,
    'a non-boolean flag is never an override');
});

await test('separator and case differences still count as the daily home', () => {
  assert.equal(shouldRefreshDailyShortcut({ home: daily + sep, dailyHome: daily }).refresh, true);
  if (process.platform === 'win32') {
    assert.equal(shouldRefreshDailyShortcut({ home: daily.toUpperCase(), dailyHome: daily }).refresh, true);
  }
});

await test('a missing home is a hard error, not a silent refresh', () => {
  assert.throws(() => shouldRefreshDailyShortcut({ home: '' }), /home is required/);
  assert.throws(() => shouldRefreshDailyShortcut({}), /home is required/);
  assert.equal(typeof dailyDesktopHome(), 'string');
});

await test('the physical shortcut contract refuses _ref/tmp for every launch dependency', () => {
  const temp = 'E:\\工作\\WorkBuddy\\WebSec\\dsh\\_ref\\tmp\\dsh-0.2.2-rc.5-stable\\DeepSeekHarness';
  assert.equal(isTemporaryShortcutPath(temp), true);
  assert.equal(isTemporaryShortcutPath('E:\\工作\\WorkBuddy\\WebSec\\dsh\\_ref\\tmp\\..\\stable'), false,
    'resolved parent traversal must not be mistaken for a temporary target');
  const paths = {
    home: daily,
    physicalDesktop: join(homedir(), 'Desktop'),
    shortcut: join(homedir(), 'Desktop', 'Saker (dsh Desktop).lnk'),
    host: 'E:\\persistent\\DeepSeekHarness',
    executable: 'E:\\persistent\\DeepSeekHarness\\DeepSeek Harness.exe',
    launcherDirectory: join(daily, 'saker-desktop-launcher'),
    launcher: join(daily, 'saker-desktop-launcher', 'Start-SakerDesktop.ps1'),
    config: join(daily, 'saker-desktop-launcher', 'saker-desktop-launch.json'),
    workspace: 'E:\\工作\\WorkBuddy\\WebSec\\dsh',
    userData: 'E:\\工作\\WorkBuddy\\WebSec\\dsh\\_ref\\desktop-data',
    profile: join(daily, 'profiles', 'desktop'),
    cftPath: 'E:\\software\\ChromeForTesting\\chrome-win64\\chrome.exe',
    labConfig: 'E:\\工作\\WorkBuddy\\WebSec\\dsh\\_ref\\private\\lab.json',
  };
  assert.equal(assertPersistentDailyShortcutPaths(paths), true);
  for (const label of Object.keys(paths)) {
    if (label === 'home') continue;
    const poisoned = { ...paths, [label]: join(temp, `replace-${label}`) };
    assert.throws(() => assertPersistentDailyShortcutPaths(poisoned), /temporary directory/,
      `${label} must reject a temporary target`);
  }
});

await test('the physical desktop only accepts the daily DSH_HOME', () => {
  assert.equal(assertDailyDesktopHome({ home: daily, dailyHome: daily }), daily);
  assert.throws(() => assertDailyDesktopHome({ home: join(homedir(), '.dsh-iso'), dailyHome: daily }),
    /only use the daily DSH_HOME/);
  assert.equal(pathsEqual(daily + sep, daily), true);
});

console.log('Fixture verification only: no Desktop installation or shortcut is touched.');
process.exitCode = failed ? 1 : 0;
