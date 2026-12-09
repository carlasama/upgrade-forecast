// --ai: Claude reads the release notes and returns the breaking changes as structured data (same `Change` shape as the
// heuristic). It also sees which API names the project uses, so it can map vague notes ("the request helper") to them.
// Claude only extracts; matching against the code and scoring the risk stay deterministic, in analyze.ts.
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import type { Change } from './analyze.ts';
import type { ReleaseNote } from './notes.ts';

const MODEL = 'claude-opus-5-5';

const Extracted = z.object({
  changes: z.array(z.object({
    version: z.string().describe('The release this change shipped in, exactly as in the <release> tag'),
    summary: z.string().describe('One sentence: what changed, in plain English'),
    kind: z.enum(['removed', 'renamed', 'signature', 'behavior', 'deprecated', 'other']),
    apis: z.array(z.string()).describe('Exported names the change affects, bare identifiers only (e.g. "debounce", "get"). Empty if none is named or clearly implied.'),
    migration: z.string().nullable().describe('How to update calling code, in one sentence, or null if the notes do not say'),
  })),
});

const SYSTEM = `You read release notes of an npm package for a developer who is about to upgrade it.
List only changes that can break or change the behavior of code that calls the package: removed or renamed exports,
changed signatures or options, changed defaults or return values, new runtime requirements, deprecations.
Skip new features, internal refactors, docs, performance work and fixes that only make broken behavior correct.
Use only what the notes say; when a note is unclear, describe it as the notes do and leave apis empty rather than guess.
In apis, prefer names from the project's list when a change clearly refers to them.`;

/** API errors as messages a CLI user can act on. */
function explain(e: unknown): never {
  if (e instanceof Anthropic.AuthenticationError) throw new Error('No valid Claude credentials. Run `ant auth login`, or set ANTHROPIC_API_KEY.');
  if (e instanceof Anthropic.RateLimitError) throw new Error('Claude API rate limit reached. Try again in a minute, or run without --ai.');
  if (e instanceof Anthropic.APIConnectionError) throw new Error('Could not reach the Claude API. Check the connection, or run without --ai.');
  if (e instanceof Anthropic.APIError) {
    const detail = (e.error as { error?: { message?: string } } | undefined)?.error?.message ?? e.message;
    if (/credit balance/i.test(detail)) throw new Error('The Claude API account has no credits left (Plans & Billing in the Claude Console).');
    throw new Error(`Claude API error (${e.status}): ${detail}`);
  }
  throw e;
}

export async function aiChanges(pkg: string, notes: ReleaseNote[], usedNames: string[]): Promise<Change[]> {
  if (!notes.length) return [];
  const client = new Anthropic();
  const releases = notes.map(n => `<release version="${n.version}">\n${n.body}\n</release>`).join('\n\n');
  const r = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: betaZodOutputFormat(Extracted) },
    system: SYSTEM,
    messages: [{
      role: 'user',
      content: `Package: ${pkg}\nAPI names this project uses: ${usedNames.join(', ') || '(none found)'}\n\n${releases}`,
    }],
  }).catch(explain);
  if (r.stop_reason === 'refusal') throw new Error('Claude declined to read these release notes.');
  if (r.stop_reason === 'max_tokens') throw new Error('The release notes produced more changes than fit in one answer; narrow the version range.');
  if (!r.parsed_output) throw new Error('Claude returned an answer that did not match the expected format.');
  const versions = new Set(notes.map(n => n.version));
  return r.parsed_output.changes
    .filter(c => versions.has(c.version))
    .map(c => ({ version: c.version, summary: c.summary, kind: c.kind, apis: c.apis.filter(a => /^[\w$]+$/.test(a)), ...(c.migration ? { migration: c.migration } : {}) }));
}
