// Which dependencies a pull request upgrades, read from package.json before and after. Works for Dependabot,
// Renovate and hand-made upgrades alike, and for several manifests in a monorepo.
import semver from 'semver';

export interface Bump {
  name: string;
  from: string;
  to: string;
  /** The package.json the change is in (repository-relative). */
  manifest: string;
}

const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

/** The lowest version a range allows, or null for git URLs, workspaces, tags and other non-semver specs. */
export function floorOf(range: string | undefined): string | null {
  if (!range || /^(workspace|file|link|git|github|https?|npm):/.test(range)) return null;
  try { return semver.minVersion(range)?.version ?? null; } catch { return null; }
}

/** Dependencies whose minimum version went up between two package.json contents. */
export function bumpsBetween(base: string | null, head: string | null, manifest = 'package.json'): Bump[] {
  const parse = (s: string | null) => { try { return s ? JSON.parse(s) : {}; } catch { return {}; } };
  const before = parse(base), after = parse(head);
  const bumps = new Map<string, Bump>();
  for (const section of SECTIONS) {
    for (const [name, range] of Object.entries<string>(after[section] ?? {})) {
      const from = floorOf(before[section]?.[name]), to = floorOf(range);
      if (from && to && semver.gt(to, from) && !bumps.has(name)) bumps.set(name, { name, from, to, manifest });
    }
  }
  return [...bumps.values()];
}

/** Names the project depends on directly (the lockfile also lists every transitive package). */
export function directDependencies(pkgJson: string | null): Set<string> {
  try {
    const m = JSON.parse(pkgJson ?? '{}');
    return new Set(SECTIONS.flatMap(s => Object.keys(m[s] ?? {})));
  } catch { return new Set(); }
}

/**
 * Direct dependencies whose installed version went up in package-lock.json (v2/v3 `packages` map, or v1
 * `dependencies`). This is the usual shape of a Dependabot PR when the range in package.json already allowed it.
 */
export function lockBumps(base: string | null, head: string | null, direct: Set<string>, manifest = 'package-lock.json'): Bump[] {
  const versions = (s: string | null) => {
    const out = new Map<string, string>();
    try {
      const lock = JSON.parse(s ?? '{}');
      for (const [key, v] of Object.entries<any>(lock.packages ?? {})) {
        if (key.startsWith('node_modules/') && !key.slice(13).includes('/node_modules/') && v?.version) out.set(key.slice(13), v.version);
      }
      for (const [name, v] of Object.entries<any>(lock.dependencies ?? {})) if (!out.has(name) && v?.version) out.set(name, v.version);
    } catch { /* not JSON */ }
    return out;
  };
  const before = versions(base), after = versions(head);
  const bumps: Bump[] = [];
  for (const name of direct) {
    const from = before.get(name), to = after.get(name);
    if (from && to && semver.valid(from) && semver.valid(to) && semver.gt(to, from)) bumps.push({ name, from, to, manifest });
  }
  return bumps;
}

/** The folder of a manifest: `packages/web/package.json` → `packages/web/`, root → ''. */
export const folderOf = (manifest: string) => manifest.slice(0, manifest.lastIndexOf('/') + 1);
