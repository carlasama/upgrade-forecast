import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findUses } from '../src/usage.ts';
import { parseGitHubRepo, sliceChangelog, versionFromTag } from '../src/notes.ts';
import { apiNames, bumpOf, forecast, heuristicChanges, match } from '../src/analyze.ts';
import { renderReport } from '../src/report.ts';

const SRC = `import _ from 'lodash';
import { debounce, throttle as th, type Foo } from 'lodash';
import get from 'lodash/get';
import * as fp from 'lodash/fp';
const { pick, omit: drop } = require('lodash');
import other from 'lodash-es';

export const f = debounce(() => {}, 100);
const v = _.get(obj, 'a.b');
fp.map(x => x)(list);
not_.get(x); obj._.get(x);
`;

test('finds named, default, namespace, subpath and require uses, and member reads', () => {
  const uses = findUses(SRC, 'lodash', 'a.ts');
  const names = uses.map(u => `${u.symbol}:${u.line}`);
  for (const n of ['default:1', 'debounce:2', 'throttle:2', 'default:3', 'pick:5', 'omit:5', 'get:9', 'map:10']) assert.ok(names.includes(n), n);
  assert.ok(!names.some(n => n.startsWith('Foo')), 'type-only import is not a runtime use');
  assert.ok(!uses.some(u => u.line === 6), 'lodash-es is a different package');
  assert.ok(!uses.some(u => u.line === 11), 'only the bound name counts, not look-alikes');
  assert.equal(uses.find(u => u.symbol === 'map')!.from, 'lodash/fp');
});

test('scoped packages and dynamic import', () => {
  const uses = findUses(`const m = await import('@scope/kit');\nm.run();\nimport { a } from '@scope/kit/sub';`, '@scope/kit');
  assert.deepEqual(uses.map(u => u.symbol).sort(), ['a', 'run']);
});

test('reads GitHub repos and release tags', () => {
  assert.deepEqual(parseGitHubRepo('git+https://github.com/axios/axios.git'), { owner: 'axios', name: 'axios' });
  assert.deepEqual(parseGitHubRepo('git@github.com:vitejs/vite.git#main'), { owner: 'vitejs', name: 'vite' });
  assert.equal(parseGitHubRepo('https://gitlab.com/x/y'), undefined);
  assert.equal(versionFromTag('v5.1.0', 'x'), '5.1.0');
  assert.equal(versionFromTag('@scope/pkg@2.0.0', '@scope/pkg'), '2.0.0');
  assert.equal(versionFromTag('other@2.0.0', '@scope/pkg'), null);
  assert.equal(versionFromTag('nightly', 'x'), null);
});

const CHANGELOG = `# Changelog

## [3.0.0] - 2026-05-01
### ⚠ BREAKING CHANGES
- Removed \`legacyParse()\`; use \`parse()\` instead.
- \`format(date, opts)\` no longer accepts a string for \`opts\`.
The default locale is now \`en-US\`.

### Features
- Added \`parseISO\` helper.

## 2.1.0
- \`toDate\` is deprecated and will be removed in 3.0.
- Faster \`format\`.

## 2.0.0
- Old stuff that should not be included.
`;

test('slices a changelog to the versions in range', () => {
  const notes = sliceChangelog(CHANGELOG, '2.0.0', '3.0.0');
  assert.deepEqual(notes.map(n => n.version), ['2.1.0', '3.0.0']);
  assert.doesNotMatch(notes[1].body, /Old stuff/);
});

test('heuristic keeps breaking items and skips features', () => {
  const changes = heuristicChanges(sliceChangelog(CHANGELOG, '2.0.0', '3.0.0'));
  const summaries = changes.map(c => c.summary);
  assert.ok(summaries.some(s => s.startsWith('Removed')));
  assert.ok(summaries.some(s => s.startsWith('The default locale')), 'prose inside a breaking section counts');
  assert.ok(summaries.some(s => s.startsWith('`toDate` is deprecated')));
  assert.ok(!summaries.some(s => /parseISO|Faster/.test(s)));
  assert.equal(changes.find(c => c.summary.startsWith('Removed'))!.kind, 'removed');
  assert.deepEqual(apiNames('Removed `legacyParse()`; use `lib.parse(x)` instead of `true`.'), ['legacyParse', 'parse']);
});

test('forecast: a removed API the code calls is high risk, and the report points at the line', () => {
  const notes = sliceChangelog(CHANGELOG, '2.0.0', '3.0.0');
  const uses = findUses(`import { legacyParse, format } from 'dates';\nlegacyParse(s);`, 'dates', 'src/x.ts');
  const f = forecast('2.0.0', '3.0.0', notes, heuristicChanges(notes), uses);
  assert.equal(f.bump, 'major');
  assert.equal(f.risk, 'high');
  const md = renderReport({ pkg: 'dates', from: '2.0.0', to: '3.0.0', forecast: f, uses, notesSource: 'CHANGELOG', notesCount: 2, extractor: 'heuristic' });
  assert.match(md, /Risk: 🔴 High/);
  assert.match(md, /`src\/x\.ts:1`/);
});

test('forecast levels without hits', () => {
  const notes = sliceChangelog(CHANGELOG, '2.0.0', '3.0.0');
  const changes = heuristicChanges(notes);
  const useOther = findUses(`import { parseISO } from 'dates';`, 'dates');
  assert.equal(forecast('2.0.0', '3.0.0', notes, changes, useOther).risk, 'medium', 'major with breaking notes stays medium');
  assert.equal(forecast('2.0.0', '3.0.0', notes, changes, []).risk, 'low', 'not imported anywhere');
  assert.equal(forecast('2.0.0', '3.0.0', [], [], useOther).risk, 'unknown', 'major with no notes');
  assert.equal(forecast('2.0.0', '2.0.5', [], [], useOther).risk, 'low');
  assert.equal(bumpOf('0.3.0', '0.4.0'), 'minor');
  assert.equal(forecast('0.3.0', '0.4.0', [], [], useOther).risk, 'unknown', '0.x minor may break');
});

test('a deprecation hit is medium, not high', () => {
  const change = { version: '2.1.0', summary: 'x', kind: 'deprecated' as const, apis: ['toDate'] };
  const uses = findUses(`import { toDate } from 'dates';`, 'dates');
  assert.equal(match([change], uses).length, 1);
  assert.equal(forecast('2.0.0', '2.1.0', [{ version: '2.1.0', body: '' }], [change], uses).risk, 'medium');
});

test('conventional changelog: fixes and chores are not breaking; flagged items and duplicates', async () => {
  const { isPointer, inRange } = await import('../src/notes.ts');
  const body = `### Bug Fixes
- remove unnecessary comment ([#1](x))
- **BREAKING:** \`resolve\` now throws on missing files
### Features
- add \`thing\`
### Breaking Changes
- remove \`legacy\` option ([#2](x))`;
  const changes = heuristicChanges([{ version: '8.0.0-beta.1', body }, { version: '8.0.0', body }]);
  assert.deepEqual(changes.map(c => c.summary.split(' ')[0]), ['`resolve`', 'remove']);
  assert.equal(changes[0].version, '8.0.0-beta.1', 'a repeated item counts once');
  assert.ok(isPointer('Please refer to [CHANGELOG.md](https://x/CHANGELOG.md) for details.'));
  assert.ok(!isPointer(body));
  assert.ok(!inRange('8.0.0-beta.1', '7.0.0', '8.0.0'), 'prereleases are skipped for a stable target');
  assert.ok(inRange('8.0.0-beta.1', '7.0.0', '8.0.0-beta.2'));
});

test('a missing major release never reads as low risk', () => {
  const uses = findUses(`import { a } from 'p';`, 'p');
  assert.equal(forecast('5.0.0', '6.1.0', [], [], uses).risk, 'unknown');
  assert.equal(forecast('5.1.0', '5.2.0', [{ version: '5.2.0', body: '- faster' }], [], uses, ['6.0.0']).risk, 'unknown');
});

test('an import of another package above does not shift the line', () => {
  const uses = findUses(`import fs from 'node:fs';\nimport { defineConfig } from 'vite';\n\nexport default defineConfig({});`, 'vite');
  assert.deepEqual(uses.map(u => `${u.symbol}:${u.line}`), ['defineConfig:2', 'defineConfig:4']);
});
