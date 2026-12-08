#!/usr/bin/env -S npx tsx
// upgrade-forecast <package> [--to <version>] [--from <version>] [--dir <project>] [--ai] [--notes <file.md>] [--json]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import semver from 'semver';
import { predict } from './engine.ts';
import { sliceChangelog, type ReleaseNote } from './notes.ts';
import { renderReport } from './report.ts';
import { scanProject } from './usage.ts';

const RISK_EXIT = { high: 2, medium: 1, low: 0, unknown: 0 } as const;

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

  let to = values.to ? semver.valid(semver.coerce(values.to)) ?? undefined : undefined;
  let local: { notes: ReleaseNote[]; source: string } | undefined;
  if (values.notes) {
    const md = fs.readFileSync(values.notes, 'utf8');
    to ??= sliceChangelog(md, '0.0.0', '999999.0.0').at(-1)?.version;
    if (!to) { console.error('No version headings found in --notes; pass --to <version>.'); return 3; }
    local = { notes: sliceChangelog(md, from, to), source: path.basename(values.notes) };
  }
  if (to && semver.lte(to, from)) { console.error(`${pkg} is already at ${from} (target ${to}). Nothing to forecast.`); return 0; }

  const r = await predict({ pkg, from, to, uses: scanProject(dir, pkg), ai: values.ai, notes: local });
  if (semver.lte(r.to, from)) { console.error(`${pkg} is already at ${from} (latest ${r.to}). Nothing to forecast.`); return 0; }
  if (values.json) console.log(JSON.stringify({ package: pkg, from, to: r.to, notesSource: r.notesSource, ...r.forecast, uses: r.uses }, null, 2));
  else console.log(renderReport(r));
  return RISK_EXIT[r.forecast.risk];
}

main().then(code => { process.exitCode = code; }, e => {
  console.error(`upgrade-forecast: ${e instanceof Error ? e.message : e}`);
  process.exitCode = 3;
});
