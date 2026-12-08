// Where does this project use a package? Finds imports and requires of `pkg` (and its subpaths),
// then the names actually touched: named imports, and members read from a default or namespace import.
// Regex-based on purpose: fast, no parser dependency, good enough to point at lines. Not a type checker.
import fs from 'node:fs';
import path from 'node:path';

export interface Use {
  /** The API name as the package exposes it: `debounce`, `default`, or a member like `get`. */
  symbol: string;
  /** Import path as written: `lodash` or `lodash/fp`. */
  from: string;
  file: string;
  line: number;
  /** The source line, trimmed, for the report. */
  code: string;
}

const EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.vue', '.svelte']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.vercel', '.turbo']);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Line number (1-based) of a character offset. */
function lineAt(src: string, offset: number): number {
  let n = 1;
  for (let i = 0; i < offset; i++) if (src.charCodeAt(i) === 10) n++;
  return n;
}

/** `{ a, b as c, type D }` → [['a','a'], ['b','c']] (exported name, local name); type-only names are skipped. */
function parseBindings(list: string): [string, string][] {
  return list
    .split(',')
    .map(s => s.trim())
    .filter(s => s && !s.startsWith('type '))
    .map(s => {
      const [exported, local] = s.split(/\s+as\s+|\s*:\s*/).map(x => x.trim());
      return [exported, local || exported] as [string, string];
    })
    .filter(([e, l]) => /^[\w$]+$/.test(e) && /^[\w$]+$/.test(l));
}

/** All uses of `pkg` in one file's source. */
export function findUses(src: string, pkg: string, file = ''): Use[] {
  const uses: Use[] = [];
  const lines = src.split(/\r?\n/);
  const spec = `(${escapeRe(pkg)}(?:/[^'"]*)?)`;
  const add = (symbol: string, from: string, offset: number) => {
    const line = lineAt(src, offset);
    uses.push({ symbol, from, file, line, code: (lines[line - 1] ?? '').trim() });
  };
  /** Local names bound to the whole module (default or namespace): their `.member` reads count as uses. */
  const objects: { local: string; from: string }[] = [];
  /** Local names bound to one export: every later mention of them is a call site. */
  const named: { exported: string; local: string; from: string; line: number }[] = [];
  const bindNamed = (list: string, from: string, at: number) => {
    for (const [exported, local] of parseBindings(list)) {
      add(exported, from, at);
      named.push({ exported, local, from, line: lineAt(src, at) });
    }
  };

  // import Default, { named } from 'pkg' | import * as ns from 'pkg' | import { named } from 'pkg'
  // the clause has no quotes or semicolons, so a match can't run across an earlier import of another package
  const importRe = new RegExp(`import\\s+(?!type\\s)([^;'"]*?)\\s+from\\s+['"]${spec}['"]`, 'g');
  for (const m of src.matchAll(importRe)) {
    const clause = m[1], from = m[2], at = m.index!;
    const ns = clause.match(/\*\s+as\s+([\w$]+)/);
    if (ns) objects.push({ local: ns[1], from });
    const braces = clause.match(/\{([\s\S]*?)\}/);
    if (braces) bindNamed(braces[1], from, at);
    const def = clause.replace(/\{[\s\S]*?\}/, '').replace(/\*\s+as\s+[\w$]+/, '').replace(/,/g, '').trim();
    if (def && /^[\w$]+$/.test(def)) { add('default', from, at); objects.push({ local: def, from }); }
  }

  // const x = require('pkg') | const { a, b: c } = require('pkg') | await import('pkg')
  const requireRe = new RegExp(`(?:const|let|var)\\s+(\\{[\\s\\S]*?\\}|[\\w$]+)\\s*=\\s*(?:await\\s+import|require)\\(\\s*['"]${spec}['"]\\s*\\)`, 'g');
  for (const m of src.matchAll(requireRe)) {
    const target = m[1], from = m[2], at = m.index!;
    if (target.startsWith('{')) bindNamed(target.slice(1, -1), from, at);
    else objects.push({ local: target, from });
  }

  // call sites of named imports: debounce(...), <Button />, fn passed as a value
  for (const { exported, local, from, line } of named) {
    const nameRe = new RegExp(`(?<![\\w$.'"\`])${escapeRe(local)}(?![\\w$'"\`:])`, 'g');
    for (const m of src.matchAll(nameRe)) {
      const at = m.index!;
      if (lineAt(src, at) <= line) continue; // the import itself (and anything above it)
      add(exported, from, at);
    }
  }

  // member reads on module objects: _.debounce(...), axios.get(...)
  for (const { local, from } of objects) {
    const memberRe = new RegExp(`(?<![\\w$.])${escapeRe(local)}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g');
    for (const m of src.matchAll(memberRe)) add(m[1], from, m.index!);
  }

  // one entry per symbol per line
  const seen = new Set<string>();
  return uses.filter(u => {
    const k = `${u.symbol}@${u.line}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export interface SourceFile { path: string; content: string }

/** Is this a source file worth scanning? `path` uses forward slashes, relative to the project root. */
export function isSource(p: string): boolean {
  const parts = p.split('/');
  if (parts.slice(0, -1).some(d => SKIP_DIRS.has(d) || (d.startsWith('.') && d !== '.storybook'))) return false;
  const name = parts.at(-1)!;
  return EXTENSIONS.has(path.extname(name)) && !name.endsWith('.d.ts');
}

/** Source files under `dir`, skipping dependencies and build output. */
export function* sourceFiles(dir: string, root = dir): Generator<SourceFile> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) yield* sourceFiles(full, root); }
    else if (isSource(rel)) yield { path: rel, content: fs.readFileSync(full, 'utf8') };
  }
}

/** Every use of `pkg` in a set of files (from disk, or from a repository archive). */
export function scanFiles(files: Iterable<SourceFile>, pkg: string): Use[] {
  const uses: Use[] = [];
  for (const f of files) if (f.content.includes(pkg)) uses.push(...findUses(f.content, pkg, f.path));
  return uses;
}

/** Every use of `pkg` in the project, with paths relative to `root`. */
export const scanProject = (root: string, pkg: string): Use[] => scanFiles(sourceFiles(root), pkg);
