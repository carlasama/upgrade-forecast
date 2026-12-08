import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { readTar } from '../src/tar.ts';
import { bumpsBetween, lockBumps, directDependencies, floorOf } from '../src/deps.ts';
import { createApp } from '../src/app.ts';
import { MARKER } from '../src/comment.ts';
import { forecast } from '../src/analyze.ts';
import { isSource, scanFiles } from '../src/usage.ts';
import type { PredictOptions } from '../src/engine.ts';

/** A tiny tar writer, enough to build GitHub-shaped archives (top folder, PAX global header, long names). */
function tar(entries: { name: string; body?: string; type?: string }[]): Buffer {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string) => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0);
    h.write(size.toString(8).padStart(11, '0') + '\0', 124);
    h.write(type, 156);
    h.write('ustar\0', 257);
    return h;
  };
  const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
  for (const e of entries) {
    const body = Buffer.from(e.body ?? '');
    if (e.name.length > 100) {
      const record = ` path=${e.name}\n`;
      let len = record.length;
      len += String(len + String(len).length).length; // "<len> path=...\n" includes its own length digits
      const pax = Buffer.from(`${len}${record}`);
      blocks.push(header('PaxHeader', pax.length, 'x'), pad(pax));
    }
    blocks.push(header(e.name, body.length, e.type ?? '0'), pad(body));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

test('reads GitHub-style tarballs: top folder stripped, long names, filters', () => {
  const long = `owner-repo-abc/src/${'deep/'.repeat(25)}x.ts`;
  const archive = tar([
    { name: 'pax_global_header', body: '52 comment=abc\n', type: 'g' },
    { name: 'owner-repo-abc/', type: '5' },
    { name: 'owner-repo-abc/src/a.ts', body: "import { x } from 'lib';" },
    { name: 'owner-repo-abc/node_modules/lib/index.js', body: 'x' },
    { name: 'owner-repo-abc/README.md', body: '# hi' },
    { name: long, body: 'export {}' },
  ]);
  const files = readTar(archive, isSource);
  assert.deepEqual(files.map(f => f.path), ['src/a.ts', long.slice(long.indexOf('/') + 1)]);
  assert.equal(scanFiles(files, 'lib')[0].symbol, 'x');
});

test('package.json bumps: ranges, sections, and specs that are not versions', () => {
  const base = JSON.stringify({ dependencies: { a: '^1.2.0', b: '~2.0.0', c: 'workspace:*' }, devDependencies: { d: '5.0.0' } });
  const head = JSON.stringify({ dependencies: { a: '^2.0.0', b: '~2.0.0', c: 'workspace:*', e: '^1.0.0' }, devDependencies: { d: '5.1.3' } });
  assert.deepEqual(bumpsBetween(base, head).map(b => `${b.name} ${b.from}→${b.to}`), ['a 1.2.0→2.0.0', 'd 5.0.0→5.1.3']);
  assert.equal(floorOf('github:x/y'), null);
  assert.deepEqual(bumpsBetween('not json', head), []);
});

test('lockfile bumps count only direct dependencies', () => {
  const lock = (v: string, t: string) => JSON.stringify({ lockfileVersion: 3, packages: {
    '': {}, 'node_modules/vite': { version: v }, 'node_modules/esbuild': { version: t }, 'node_modules/x/node_modules/vite': { version: '1.0.0' },
  } });
  const direct = directDependencies(JSON.stringify({ devDependencies: { vite: '^5.4.0' } }));
  assert.deepEqual(lockBumps(lock('5.4.10', '0.21.0'), lock('5.4.21', '0.25.0'), direct).map(b => `${b.name} ${b.from}→${b.to}`), ['vite 5.4.10→5.4.21']);
});

/** A fake GitHub for one pull request: files by ref, PR file list, archive, comments. */
function fakeGitHub(opts: { files: Record<string, Record<string, string>>; changed: string[]; archive: Buffer; comments?: any[] }) {
  const comments = opts.comments ?? [];
  const calls: string[] = [];
  const octokit = {
    paginate: async (fn: (p: any) => Promise<{ data: any[] }>, params: any) => (await fn(params)).data,
    rest: {
      pulls: { listFiles: async () => ({ data: opts.changed.map(filename => ({ filename, status: 'modified' })) }) },
      repos: {
        getContent: async ({ path, ref }: any) => {
          const body = opts.files[ref]?.[path];
          if (body === undefined) throw Object.assign(new Error('Not Found'), { status: 404 });
          return { data: body };
        },
        downloadTarballArchive: async () => ({ data: opts.archive.buffer.slice(opts.archive.byteOffset, opts.archive.byteOffset + opts.archive.length) }),
      },
      issues: {
        listComments: async () => ({ data: comments }),
        createComment: async ({ body }: any) => { calls.push('create'); comments.push({ id: comments.length + 1, body, user: { type: 'Bot' } }); },
        updateComment: async ({ comment_id, body }: any) => { calls.push('update'); comments.find(c => c.id === comment_id).body = body; },
      },
    },
  };
  return { octokit, comments, calls };
}

async function deliver(app: ReturnType<typeof createApp>, gh: ReturnType<typeof fakeGitHub>) {
  let handler: ((ctx: any) => Promise<void>) | undefined;
  app({ on: (_events: unknown, fn: any) => { handler = fn; } } as any, {} as any);
  const repo = { owner: 'o', repo: 'r' };
  await handler!({
    payload: { pull_request: { number: 7, base: { sha: 'base1' }, head: { sha: 'head1234567' } } },
    octokit: gh.octokit,
    repo: (o: object = {}) => ({ ...repo, ...o }),
    issue: (o: object = {}) => ({ ...repo, issue_number: 7, ...o }),
    log: { info() {}, warn() {} },
  });
}

test('app: a Dependabot-style PR gets one comment, updated on the next push', async () => {
  const pkgBase = JSON.stringify({ dependencies: { dates: '^2.0.0', other: '^1.0.0' } });
  const pkgHead = JSON.stringify({ dependencies: { dates: '^3.0.0', other: '^1.0.0' } });
  const archive = tar([{ name: 'o-r-head/src/x.ts', body: "import { legacyParse } from 'dates';\nlegacyParse(s);" }]);
  const gh = fakeGitHub({ files: { base1: { 'package.json': pkgBase }, head1234567: { 'package.json': pkgHead } }, changed: ['package.json', 'src/y.ts'], archive });

  const seen: PredictOptions[] = [];
  const predict = async (o: PredictOptions) => {
    seen.push(o);
    const uses = scanFiles(o.files!, o.pkg);
    const change = { version: '3.0.0', summary: 'Removed `legacyParse()`', kind: 'removed' as const, apis: ['legacyParse'] };
    return { pkg: o.pkg, from: o.from, to: o.to!, uses, notesSource: 'test', notesCount: 1, extractor: 'heuristic' as const,
      forecast: forecast(o.from, o.to!, [{ version: '3.0.0', body: '' }], [change], uses) };
  };
  const app = createApp({ predict });

  await deliver(app, gh);
  assert.deepEqual(seen.map(o => `${o.pkg} ${o.from}→${o.to}`), ['dates 2.0.0→3.0.0']);
  assert.deepEqual(gh.calls, ['create']);
  const body = gh.comments[0].body as string;
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /Upgrade Forecast: 🔴 High/);
  assert.match(body, /\| `dates` \| 2\.0\.0 → 3\.0\.0 \| 🔴 High \| 2 line\(s\) \|/, 'the import and the call');
  assert.match(body, /<details open>/);
  assert.match(body, /`src\/x\.ts:2`/);
  assert.match(body, /For commit head123\./);

  await deliver(app, gh);
  assert.deepEqual(gh.calls, ['create', 'update'], 'the second push edits the same comment');
});

test('app: a PR that upgrades nothing gets no comment', async () => {
  const same = JSON.stringify({ dependencies: { a: '^1.0.0' } });
  const gh = fakeGitHub({ files: { base1: { 'package.json': same }, head1234567: { 'package.json': same } }, changed: ['package.json'], archive: tar([]) });
  await deliver(createApp({ predict: async () => { throw new Error('should not run'); } }), gh);
  assert.deepEqual(gh.calls, []);
});

test('app: a failing forecast is reported, not fatal', async () => {
  const gh = fakeGitHub({
    files: { base1: { 'package.json': '{"dependencies":{"a":"1.0.0"}}' }, head1234567: { 'package.json': '{"dependencies":{"a":"2.0.0"}}' } },
    changed: ['package.json'], archive: tar([]),
  });
  await deliver(createApp({ predict: async () => { throw new Error('npm is down'); } }), gh);
  assert.match(gh.comments[0].body, /⚠️ not forecast \| npm is down/);
});
