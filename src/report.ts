// The forecast as Markdown: the same text goes to the terminal now and to a pull request comment later.
import type { Forecast, Risk } from './analyze.ts';
import type { Use } from './usage.ts';

const BADGE: Record<Risk, string> = { high: '🔴 High', medium: '🟠 Medium', low: '🟢 Low', unknown: '⚪ Unknown' };

export interface ReportInput {
  pkg: string;
  from: string;
  to: string;
  forecast: Forecast;
  uses: Use[];
  notesSource: string;
  notesCount: number;
  extractor: 'heuristic' | 'claude';
  /** Set when Claude was asked to read the notes but could not; the heuristic was used instead. */
  aiError?: string;
}

const where = (u: Use) => `\`${u.file}:${u.line}\``;

export function renderReport(r: ReportInput): string {
  const f = r.forecast;
  const out: string[] = [];
  out.push(`## Upgrade forecast: \`${r.pkg}\` ${r.from} → ${r.to}`);
  out.push('');
  out.push(`**Risk: ${BADGE[f.risk]}** · ${f.bump} bump · ${r.uses.length} use(s) in ${new Set(r.uses.map(u => u.file)).size} file(s)`);
  out.push('');
  for (const reason of f.reasons) out.push(`- ${reason}`);

  if (f.hits.length) {
    out.push('', '### What breaks here', '');
    for (const { change, uses } of f.hits) {
      out.push(`**${change.version}** · ${change.kind} · ${change.summary}`);
      if (change.migration) out.push(`> ${change.migration}`);
      for (const u of uses.slice(0, 8)) out.push(`- ${where(u)} \`${u.code.slice(0, 120)}\``);
      if (uses.length > 8) out.push(`- …and ${uses.length - 8} more`);
      out.push('');
    }
  }

  const unmatched = f.changes.filter(c => !f.hits.some(h => h.change === c));
  if (unmatched.length) {
    out.push('', `<details><summary>${unmatched.length} other listed change(s) that name no API used here</summary>`, '');
    for (const c of unmatched.slice(0, 40)) out.push(`- **${c.version}** · ${c.kind} · ${c.summary}`);
    if (unmatched.length > 40) out.push(`- …and ${unmatched.length - 40} more`);
    out.push('', '</details>');
  }

  if (r.uses.length) {
    const symbols = [...new Set(r.uses.map(u => u.symbol))].sort();
    out.push('', `<details><summary>APIs this project uses (${symbols.length})</summary>`, '', symbols.map(s => `\`${s}\``).join(' · '), '', '</details>');
  }

  out.push('', `<sub>Notes: ${r.notesCount} release(s) from ${r.notesSource}. Changes read by ${r.extractor === 'claude' ? 'Claude' : r.aiError ? `keyword heuristic, because Claude was not available: ${r.aiError.replace(/\.$/, '')}` : 'keyword heuristic (run with --ai for a closer read)'}. Matching is by name: a hit means the code calls that API, not that it will fail.</sub>`);
  return out.join('\n');
}
