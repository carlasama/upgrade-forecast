// One forecast, start to finish: notes → changes → uses → risk. Shared by the CLI and the GitHub App,
// which differ only in where the source files come from (the disk, or a repository archive).
import { forecast, heuristicChanges, type Change } from './analyze.ts';
import { fetchNotes, missingMajors, packageInfo, type ReleaseNote } from './notes.ts';
import type { ReportInput } from './report.ts';
import { scanFiles, type SourceFile, type Use } from './usage.ts';

export interface PredictOptions {
  pkg: string;
  from: string;
  /** Target version; default: latest on npm. */
  to?: string;
  /** Source files, or uses already found. */
  files?: Iterable<SourceFile>;
  uses?: Use[];
  ai?: boolean;
  /** Notes already in hand (offline): skips npm and GitHub. */
  notes?: { notes: ReleaseNote[]; source: string };
}

/** With ai, Claude reads the notes; if that fails (no credits, no credentials, an outage), the keyword
 *  heuristic still gives a forecast and aiError says why Claude was not used. */
export async function extractChanges(pkg: string, notes: ReleaseNote[], uses: Use[], ai: boolean): Promise<{ changes: Change[]; extractor: ReportInput['extractor']; aiError?: string }> {
  if (!ai) return { changes: heuristicChanges(notes), extractor: 'heuristic' };
  try {
    const { aiChanges } = await import('./ai.ts');
    return { changes: await aiChanges(pkg, notes, [...new Set(uses.map(u => u.symbol))]), extractor: 'claude' };
  } catch (e) {
    return { changes: heuristicChanges(notes), extractor: 'heuristic', aiError: e instanceof Error ? e.message : String(e) };
  }
}

export async function predict(o: PredictOptions): Promise<ReportInput> {
  const uses = o.uses ?? scanFiles(o.files ?? [], o.pkg);
  let to = o.to, notes: ReleaseNote[], source: string, missing: string[] = [];
  if (o.notes) {
    ({ notes, source } = o.notes);
    if (!to) throw new Error('A target version is needed with local notes.');
  } else {
    const info = await packageInfo(o.pkg);
    to ??= info.latest;
    ({ notes, source } = await fetchNotes(info, o.from, to));
    missing = missingMajors(info, notes, o.from, to);
  }
  const { changes, extractor, aiError } = await extractChanges(o.pkg, notes, uses, !!o.ai);
  return {
    pkg: o.pkg, from: o.from, to: to!, uses, notesSource: source, notesCount: notes.length, extractor, aiError,
    forecast: forecast(o.from, to!, notes, changes, uses, missing),
  };
}
