// Release notes between two versions of an npm package: GitHub Releases first, CHANGELOG.md as a fallback.
// The network parts are thin; the parsing (tags, changelog sections) is pure and tested.
import semver from 'semver';

export interface ReleaseNote {
  version: string;
  /** Markdown body of that release. */
  body: string;
  url?: string;
}

export interface PackageInfo {
  name: string;
  latest: string;
  versions: string[];
  repo?: { owner: string; name: string };
}

const UA = { 'User-Agent': 'upgrade-forecast' };

/** `git+https://github.com/lodash/lodash.git` → { owner: 'lodash', name: 'lodash' }. */
export function parseGitHubRepo(url: string | undefined): PackageInfo['repo'] {
  const m = url?.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[#/].*)?$/);
  return m ? { owner: m[1], name: m[2] } : undefined;
}

/**
 * The version a release tag stands for, or null when the tag belongs to another package.
 * Handles `v5.0.0`, `5.0.0`, and monorepo tags like `@scope/pkg@5.0.0` or `pkg@5.0.0`.
 */
export function versionFromTag(tag: string, pkg: string): string | null {
  const at = tag.lastIndexOf('@');
  if (at > 0) {
    if (tag.slice(0, at) !== pkg) return null;
    tag = tag.slice(at + 1);
  }
  const v = semver.valid(tag.replace(/^v/, ''));
  return v;
}

/** from < v ≤ to. Prereleases only count when the target itself is a prerelease. */
export const inRange = (v: string, from: string, to: string) =>
  semver.gt(v, from) && semver.lte(v, to) && (!semver.prerelease(v) || !!semver.prerelease(to));

/** A release body that only says "see the changelog" carries no notes of its own. */
export const isPointer = (body: string) => body.trim().length < 400 && /change ?log/i.test(body) && !/^\s*[-*]\s/m.test(body);

/** Major releases (x.0.0) in range that have no notes: the forecast is blind to their breaking changes. */
export function missingMajors(info: PackageInfo, notes: ReleaseNote[], from: string, to: string): string[] {
  const have = new Set(notes.map(n => n.version));
  return info.versions
    .filter(v => inRange(v, from, to) && !semver.prerelease(v) && semver.minor(v) === 0 && semver.patch(v) === 0 && !have.has(v))
    .sort(semver.compare);
}

/**
 * Splits a CHANGELOG into one note per version heading in (from, to].
 * Recognizes `## 5.0.0`, `## [5.0.0] - 2026-01-01`, `# v5.0.0 (2026-01-01)` and similar.
 */
export function sliceChangelog(md: string, from: string, to: string): ReleaseNote[] {
  const notes: ReleaseNote[] = [];
  const heading = /^#{1,3}\s+\[?v?(\d+\.\d+\.\d+(?:-[\w.]+)?)\]?.*$/gm;
  const marks = [...md.matchAll(heading)];
  marks.forEach((m, i) => {
    const v = semver.valid(m[1]);
    if (!v || !inRange(v, from, to)) return;
    const end = i + 1 < marks.length ? marks[i + 1].index! : md.length;
    notes.push({ version: v, body: md.slice(m.index! + m[0].length, end).trim() });
  });
  return notes.sort((a, b) => semver.compare(a.version, b.version));
}

async function getJson(url: string, headers: Record<string, string> = {}): Promise<any> {
  const r = await fetch(url, { headers: { ...UA, ...headers } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

export async function packageInfo(pkg: string): Promise<PackageInfo> {
  const doc = await getJson(`https://registry.npmjs.org/${pkg.replace('/', '%2F')}`);
  const repoUrl = typeof doc.repository === 'string' ? doc.repository : doc.repository?.url;
  return {
    name: pkg,
    latest: doc['dist-tags']?.latest,
    versions: Object.keys(doc.versions ?? {}).filter(v => semver.valid(v)),
    repo: parseGitHubRepo(repoUrl) ?? (/^[\w.-]+\/[\w.-]+$/.test(repoUrl ?? '') ? parseGitHubRepo(`github.com/${repoUrl}`) : undefined),
  };
}

const githubHeaders = (): Record<string, string> =>
  process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};

async function githubReleases(info: PackageInfo, from: string, to: string): Promise<ReleaseNote[]> {
  if (!info.repo) return [];
  const notes: ReleaseNote[] = [];
  for (let page = 1; page <= 5; page++) {
    const list: any[] = await getJson(
      `https://api.github.com/repos/${info.repo.owner}/${info.repo.name}/releases?per_page=100&page=${page}`,
      { Accept: 'application/vnd.github+json', ...githubHeaders() },
    );
    for (const r of list) {
      const v = versionFromTag(r.tag_name ?? '', info.name);
      if (v && inRange(v, from, to) && r.body?.trim() && !isPointer(r.body)) notes.push({ version: v, body: r.body, url: r.html_url });
    }
    if (list.length < 100) break;
    // releases come newest first: once a page ends below `from`, older pages are not needed
    const last = versionFromTag(list.at(-1)?.tag_name ?? '', info.name);
    if (last && semver.lte(last, from)) break;
  }
  return notes.sort((a, b) => semver.compare(a.version, b.version));
}

async function changelog(info: PackageInfo, from: string, to: string): Promise<ReleaseNote[]> {
  if (!info.repo) return [];
  const unscoped = info.name.replace(/^@[^/]+\//, '');
  // monorepos keep one changelog per package
  const files = ['CHANGELOG.md', 'History.md', 'CHANGES.md', `packages/${unscoped}/CHANGELOG.md`, `packages/${info.name}/CHANGELOG.md`];
  for (const file of files) {
    const r = await fetch(`https://raw.githubusercontent.com/${info.repo.owner}/${info.repo.name}/HEAD/${file}`, { headers: UA });
    if (r.ok) {
      const notes = sliceChangelog(await r.text(), from, to);
      if (notes.length) return notes;
    }
  }
  return [];
}

/**
 * Release notes for every version in (from, to], plus where they came from. GitHub Releases first; the changelog
 * fills the versions whose release has no notes of its own (common for majors that say "see CHANGELOG.md").
 */
export async function fetchNotes(info: PackageInfo, from: string, to: string): Promise<{ notes: ReleaseNote[]; source: string }> {
  let releases: ReleaseNote[] = [];
  try {
    releases = await githubReleases(info, from, to);
  } catch (e) {
    console.error(`warning: GitHub releases unavailable (${(e as Error).message}); using the changelog`);
  }
  const fromChangelog = await changelog(info, from, to).catch(() => []);
  const have = new Set(releases.map(n => n.version));
  const extra = fromChangelog.filter(n => !have.has(n.version));
  const notes = [...releases, ...extra].sort((a, b) => semver.compare(a.version, b.version));
  const source = [releases.length && 'GitHub Releases', extra.length && 'CHANGELOG'].filter(Boolean).join(' + ') || 'none';
  return { notes, source };
}
