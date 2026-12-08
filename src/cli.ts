#!/usr/bin/env -S npx tsx
// upgrade-forecast <package> [--to <version>] [--from <version>] [--dir <project>] [--ai] [--notes <file.md>] [--json]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import semver from 'semver';
import { forecast, heuristicChanges, type Change } from './analyze.ts';
import { fetchNotes, missingMajors, packageInfo, sliceChangelog, type ReleaseNote } from './notes.ts';
import { renderReport } from './report.ts';
import { scanProject } from './usage.ts';

const HELP = `upgrade-forecast <package> [options]

Reads the release notes between the version you have and the one you are upgrading to,
and points to the lines of your code that the breaking changes touch.

Options
  --to <version>     target version (default: latest on npm)
  --from <version>   current version (default: installed, or the range in package.json)
  --dir <path>       project to scan (default: current folder)
  --ai               let Claude read the notes (needs \`ant auth login\` or ANTHROPIC_API_KEY)
  --notes <file>     use a local changelog instead of fetching (offline)
  --json             print the forecast as JSON
  -h, --help         show this help

Exit code: 0 low/unknown, 1 medium, 2 high, 3 error. Usable as a CI gate.`;

function installedVersion(dir: string, pkg: string): string | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', pkg, 'package.json'), 'utf8')).version;
  } catch { /* not installed */ }
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const range = manifest.dependencies?.[pkg] ?? manifest.devDependencies?.[pkg] ?? manifest.peerDependencies?.[pkg];
    return range ? semver.minVersion(range)?.version ?? null : null;
  } catch { return null; }
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      to: { type: 'string' }, from: { type: 'string' }, dir: { type: 'string', default: '.' },
      ai: { type: 'boolean', default: false }, notes: { type: 'string' }, json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const pkg = positionals[0];
  if (values.help || !pkg) { console.log(HELP); return values.help ? 0 : 3; }

  const dir = path.resolve(values.dir!);
  const from = values.from ? semver.valid(semver.coerce(values.from)) : installedVersion(dir, pkg);
  if (!from) { console.error(`Could not tell which version of ${pkg} ${dir} uses. Pass --from <version>.`); return 3; }

  let notes: ReleaseNote[], source: string, to: string;
  let missing: string[] = [];
  if (values.notes) {
    to = values.to ? semver.valid(semver.coerce(values.to))! : '';
    const md = fs.readFileSync(values.notes, 'utf8');
    if (!to) {
      const all = sliceChangelog(md, '0.0.0', '999999.0.0');
      to = all.at(-1)?.version ?? '';
    }
    if (!to) { console.error('No version headings found in --notes; pass --to <version>.'); return 3; }
    notes = sliceChangelog(md, from, to);
    source = path.basename(values.notes);
  } else {
    const info = await packageInfo(pkg);
    to = values.to ? (semver.valid(semver.coerce(values.to)) ?? '') : info.latest;
    if (!to) { console.error(`Unknown target version for ${pkg}.`); return 3; }
    ({ notes, source } = await fetchNotes(info, from, to));
    missing = missingMajors(info, notes, from, to);
  }
  if (semver.lte(to, from)) { console.error(`${pkg} is already at ${from} (target ${to}). Nothing to forecast.`); return 0; }

  const uses = scanProject(dir, pkg);
  let changes: Change[];
  let extractor: 'heuristic' | 'claude' = 'heuristic';
  if (values.ai) {
    const { aiChanges } = await import('./ai.ts');
    changes = await aiChanges(pkg, notes, [...new Set(uses.map(u => u.symbol))]);
    extractor = 'claude';
  } else {
    changes = heuristicChanges(notes);
  }

  const f = forecast(from, to, notes, changes, uses, missing);
  if (values.json) console.log(JSON.stringify({ package: pkg, from, to, notesSource: source, ...f, uses }, null, 2));
  else console.log(renderReport({ pkg, from, to, forecast: f, uses, notesSource: source, notesCount: notes.length, extractor }));
  return { high: 2, medium: 1, low: 0, unknown: 0 }[f.risk];
}

main().then(code => { process.exitCode = code; }, e => {
  console.error(`upgrade-forecast: ${e instanceof Error ? e.message : e}`);
  process.exitCode = 3;
});
