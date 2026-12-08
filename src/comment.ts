// The pull request comment: a summary table, then one collapsible forecast per package (open when risk is high).
import type { Risk } from './analyze.ts';
import type { Bump } from './deps.ts';
import { renderReport, type ReportInput } from './report.ts';

/** Hidden marker: lets the app find and update its own comment instead of posting a new one per push. */
export const MARKER = '<!-- upgrade-forecast -->';

export type Outcome =
  | { bump: Bump; report: ReportInput; error?: undefined; skipped?: undefined }
  | { bump: Bump; error: string; report?: undefined; skipped?: undefined }
  | { bump: Bump; skipped: true; report?: undefined; error?: undefined };

const BADGE: Record<Risk, string> = { high: '🔴 High', medium: '🟠 Medium', low: '🟢 Low', unknown: '⚪ Unknown' };
const ORDER: Record<Risk, number> = { high: 0, medium: 1, unknown: 2, low: 3 };

const riskOf = (o: Outcome) => o.report?.forecast.risk;

export function renderComment(outcomes: Outcome[], sha: string): string {
  const sorted = [...outcomes].sort((a, b) => (riskOf(a) ? ORDER[riskOf(a)!] : 4) - (riskOf(b) ? ORDER[riskOf(b)!] : 4));
  const worst = sorted.find(o => o.report)?.report?.forecast.risk;
  const out = [MARKER, `### Upgrade Forecast${worst ? `: ${BADGE[worst]}` : ''}`, ''];

  if (sorted.every(o => o.skipped)) {
    out.push(`This pull request upgrades ${outcomes.length} packages, too many to forecast one by one. Split it, or run the CLI on the ones that matter:`, '');
    for (const { bump } of sorted) out.push(`- \`${bump.name}\` ${bump.from} → ${bump.to}`);
  } else {
    out.push('| Package | Upgrade | Risk | Touches |', '| --- | --- | --- | --- |');
    for (const o of sorted) {
      const b = o.bump;
      const cell = o.report
        ? `${BADGE[o.report.forecast.risk]} | ${o.report.forecast.hits.reduce((n, h) => n + h.uses.length, 0)} line(s)`
        : `⚠️ not forecast | ${o.error ?? ''}`;
      out.push(`| \`${b.name}\` | ${b.from} → ${b.to} | ${cell} |`);
    }
    for (const o of sorted) {
      if (!o.report) continue;
      const open = o.report.forecast.risk === 'high' ? ' open' : '';
      out.push('', `<details${open}><summary><b>${o.bump.name}</b> ${o.bump.from} → ${o.bump.to}</summary>`, '', renderReport(o.report), '', '</details>');
    }
  }
  out.push('', `<sub>For commit ${sha.slice(0, 7)}. Updated on every push.</sub>`);
  return out.join('\n');
}
