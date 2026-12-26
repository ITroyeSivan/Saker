#!/usr/bin/env node
// Dry-run by default. Merge additive rows from the pre-restore safety snapshot
// into the restored database; never overwrite conflicting rows.
import { inspectDesktopMerge } from './lib/desktop-merge.mjs'

const argv = process.argv.slice(2)
const value = flag => { const index = argv.indexOf(flag); return index < 0 ? undefined : argv[index + 1] }
const known = new Set(['--home', '--safety', '--apply'])
for (let i = 0; i < argv.length; i += 1) {
  if (!known.has(argv[i])) throw new Error(`Unknown argument: ${argv[i]}`)
  if (argv[i] !== '--apply') i += 1
}
const home = value('--home')
const safety = value('--safety')
if (!home || !safety) throw new Error('usage: node scripts/merge-restored-data.mjs --home <.dsh> --safety <backups/desktop-pre-restore-...> [--apply]')
const report = inspectDesktopMerge({ home, safety, apply: argv.includes('--apply') })
console.log(JSON.stringify(report, null, 2))
if (report.status === 'blocked') process.exitCode = 3
else if (report.conflicts.length) process.exitCode = 2
else process.exitCode = 0

