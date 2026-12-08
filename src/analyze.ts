// From release notes to a forecast: which changes can break code, which of them this project touches, and how risky
// the upgrade is. Two extractors produce the same `Change[]`: a keyword heuristic (offline, free) and Claude (--ai).
// The matching against the code and the risk score are the same for both, so the AI only reads; it never decides alone.
import semver from 'semver';
import type { ReleaseNote } from './notes.ts';
import type { Use } from './usage.ts';

export type Kind = 'removed' | 'renamed' | 'signature' | 'behavior' | 'deprecated' | 'other';

export interface Change {
  version: string;
  summary: string;
  kind: Kind;
  /** API names the change is about (`debounce`, `get`); matched against the names the code uses. */
  apis: string[];
  migration?: string;
}

export interface Hit { change: Change; uses: Use[] }

export type Risk = 'high' | 'medium' | 'low' | 'unknown';

export interface Forecast {
  bump: 'major' | 'minor' | 'patch' | 'prerelease' | 'none';
  risk: Risk;
  reasons: string[];
  changes: Change[];
  hits: Hit[];
}

const BREAKING_WORDS = /\bbreaking\b|\bremoved?\b|\bno longer\b|\brenamed?\b|\bdropp?ed\b|\bdeprecat|\bmust now\b|\binstead of\b|\breplaced?\b|\bnow (?:requires|returns|throws)\b/i;
const BREAKING_HEADING = /^#{1,6}\s.*(breaking|⚠|💥|removed|migration)/i;
/** Conventional-changelog sections that never hold breaking changes (unless an item says BREAKING itself). */
const QUIET_HEADING = /^#{1,6}\s.*\b(bug ?fix(es)?|fixes|features?|chores?|miscellaneous|refactor(ing)?|code refactoring|docs?|documentation|perf(ormance)?|tests?|build|ci|dependencies|deps|reverts?|styles?)\b/i;
const ANY_HEADING = /^#{1,6}\s/;

function kindOf(text: string): Kind {
  // "remove deprecated X" is a removal: check removal first
  if (/\bremoved?\b|\bdropp?ed\b|\bno longer (?:exported|available|supported)\b/i.test(text)) return 'removed';
  if (/\bdeprecat/i.test(text)) return 'deprecated';
  if (/\brenamed?\b|\binstead of\b|\breplaced?\b/i.test(text)) return 'renamed';
  if (/\bargument|\bparameter|\bsignature|\boption\b|\boptions\b/i.test(text)) return 'signature';
  if (/\bnow\b|\bdefault\b|\bbehaviou?r\b/i.test(text)) return 'behavior';
  return 'other';
}

/** API names mentioned in code spans: `debounce`, `_.get()`, `axios.create(config)`, `Foo#bar` → the last identifier. */
export function apiNames(text: string): string[] {
  const names = new Set<string>();
  for (const [, span] of text.matchAll(/`([^`\n]+)`/g)) {
    const head = span.split('(')[0].trim();
    const m = head.match(/([A-Za-z_$][\w$]*)\s*$/);
    if (m && m[1].length > 1 && !/^(true|false|null|undefined|npm|yarn|node)$/.test(m[1])) names.add(m[1]);
  }
  return [...names];
}

/** Heuristic: list items under a "breaking" heading, plus any line that reads like a breaking change. */
export function heuristicChanges(notes: ReleaseNote[]): Change[] {
  const changes: Change[] = [];
  const seen = new Set<string>(); // a change repeated in a prerelease and the final release counts once
  for (const note of notes) {
    let section: 'breaking' | 'quiet' | 'other' = 'other';
    for (const raw of note.body.split(/\r?\n/)) {
      const line = raw.trim();
      if (ANY_HEADING.test(line)) {
        section = BREAKING_HEADING.test(line) ? 'breaking' : QUIET_HEADING.test(line) ? 'quiet' : 'other';
        continue;
      }
      if (!line) continue;
      const item = line.replace(/^[-*+]\s+|^\d+\.\s+/, '');
      const flagged = /\bBREAKING\b|⚠️?\s*breaking/i.test(item);
      if (section === 'quiet' && !flagged) continue;
      if (item === line && section !== 'breaking') continue; // prose outside a breaking section: too noisy
      if (section !== 'breaking' && !flagged && !BREAKING_WORDS.test(item)) continue;
      const summary = item.replace(/^\*\*breaking( change)?s?:?\*\*:?\s*/i, '').slice(0, 300);
      const key = summary.replace(/\s*\(\[#\d+\].*$/, '').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      changes.push({ version: note.version, summary, kind: kindOf(summary), apis: apiNames(summary) });
    }
  }
  return changes;
}

/** Which changes touch code this project has. A change with no API names can't be matched, so it never hits. */
export function match(changes: Change[], uses: Use[]): Hit[] {
  const bySymbol = new Map<string, Use[]>();
  for (const u of uses) bySymbol.set(u.symbol, [...(bySymbol.get(u.symbol) ?? []), u]);
  const hits: Hit[] = [];
  for (const change of changes) {
    const touched = change.apis.flatMap(a => bySymbol.get(a) ?? []);
    if (touched.length) hits.push({ change, uses: touched });
  }
  return hits;
}

export function bumpOf(from: string, to: string): Forecast['bump'] {
  if (semver.eq(from, to)) return 'none';
  const d = semver.diff(from, to);
  if (d === 'major' || d === 'premajor') return 'major';
  if (d === 'minor' || d === 'preminor') return 'minor';
  if (d === 'patch' || d === 'prepatch') return 'patch';
  return 'prerelease';
}

const STRONG: Kind[] = ['removed', 'renamed', 'signature'];

export function forecast(from: string, to: string, notes: ReleaseNote[], changes: Change[], uses: Use[], missing: string[] = []): Forecast {
  const bump = bumpOf(from, to);
  const hits = match(changes, uses);
  const reasons: string[] = [];
  let risk: Risk;

  // 0.x: a minor bump may break by semver's own rules
  const zeroMajor = semver.major(from) === 0 && bump === 'minor';
  if (hits.some(h => STRONG.includes(h.change.kind))) {
    risk = 'high';
    reasons.push(`${hits.length} breaking change(s) touch APIs this project calls.`);
  } else if (hits.length) {
    risk = 'medium';
    reasons.push(`${hits.length} change(s) in behavior or deprecations touch APIs this project calls.`);
  } else if (!uses.length) {
    risk = 'low';
    reasons.push('No imports of this package were found in the source (it may be used only by tooling or other dependencies).');
  } else if (!notes.length) {
    risk = bump === 'major' || zeroMajor ? 'unknown' : 'low';
    reasons.push('No release notes were found for this range, so nothing could be checked against the code.');
  } else if ((bump === 'major' || zeroMajor) && changes.length) {
    risk = 'medium';
    reasons.push(`A ${zeroMajor ? '0.x minor' : 'major'} upgrade with ${changes.length} listed breaking change(s); none names an API found in the code, but some may be about behavior.`);
  } else {
    risk = 'low';
    reasons.push(changes.length ? 'The listed changes do not name any API this project calls.' : 'The release notes list no breaking changes.');
  }
  // a major release with no notes may hide breaking changes: never call that upgrade low risk
  if (missing.length && uses.length) {
    reasons.push(`No release notes found for ${missing.join(', ')}; their breaking changes could not be checked. Read their migration guides.`);
    if (risk === 'low') risk = 'unknown';
  }
  if (bump === 'major') reasons.push(`Major version bump (${from} → ${to}).`);
  return { bump, risk, reasons, changes, hits };
}
