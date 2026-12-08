// The GitHub App: when a pull request changes package.json or package-lock.json, forecast each upgraded dependency
// against the code in that commit and keep one comment on the PR up to date.
// Permissions: contents read, pull requests write. Events: pull_request.
import type { ApplicationFunction, Context } from 'probot';
import { bumpsBetween, directDependencies, folderOf, lockBumps, type Bump } from './deps.ts';
import { predict as realPredict } from './engine.ts';
import { renderComment, MARKER, type Outcome } from './comment.ts';
import { readTar } from './tar.ts';
import { isSource, type SourceFile } from './usage.ts';

/** More than this in one PR (a lockfile refresh) is summarized instead of forecast one by one. */
const MAX_PACKAGES = 12;

export interface AppOptions {
  predict?: typeof realPredict;
  /** Let Claude read the release notes (needs Anthropic credentials on the server). */
  ai?: boolean;
}

type PrContext = Context<'pull_request.opened' | 'pull_request.synchronize' | 'pull_request.reopened'>;

/** A file's text at a commit, or null if it does not exist there. */
async function fileAt(context: PrContext, path: string, ref: string): Promise<string | null> {
  try {
    const { data } = await context.octokit.rest.repos.getContent(context.repo({ path, ref, mediaType: { format: 'raw' } }));
    return typeof data === 'string' ? data : null;
  } catch (e) {
    if ((e as { status?: number }).status === 404) return null;
    throw e;
  }
}

/** Every dependency this PR upgrades, from the manifests and lockfiles it touches. */
export async function findBumps(context: PrContext): Promise<Bump[]> {
  const pr = context.payload.pull_request;
  const files = await context.octokit.paginate(context.octokit.rest.pulls.listFiles, context.repo({ pull_number: pr.number, per_page: 100 }));
  const manifests = files
    .filter(f => f.status !== 'removed' && /(^|\/)(package\.json|package-lock\.json)$/.test(f.filename) && !f.filename.includes('node_modules/'))
    .map(f => f.filename);
  const found = new Map<string, Bump>();
  for (const path of manifests) {
    const [base, head] = await Promise.all([fileAt(context, path, pr.base.sha), fileAt(context, path, pr.head.sha)]);
    let bumps: Bump[];
    if (path.endsWith('package-lock.json')) {
      const pkgJson = await fileAt(context, `${folderOf(path)}package.json`, pr.head.sha);
      bumps = lockBumps(base, head, directDependencies(pkgJson), path);
    } else {
      bumps = bumpsBetween(base, head, path);
    }
    // a range bump and its lockfile bump are the same upgrade: keep the higher, exact lockfile version
    for (const b of bumps) {
      const key = `${folderOf(b.manifest)}${b.name}`;
      const prev = found.get(key);
      if (!prev || b.manifest.endsWith('package-lock.json')) found.set(key, b);
    }
  }
  return [...found.values()];
}

async function upsertComment(context: PrContext, body: string): Promise<void> {
  const comments = await context.octokit.paginate(context.octokit.rest.issues.listComments, context.issue({ per_page: 100 }));
  const mine = comments.find(c => c.body?.includes(MARKER) && c.user?.type === 'Bot');
  if (mine) await context.octokit.rest.issues.updateComment(context.repo({ comment_id: mine.id, body }));
  else await context.octokit.rest.issues.createComment(context.issue({ body }));
}

export function createApp(options: AppOptions = {}): ApplicationFunction {
  const predict = options.predict ?? realPredict;
  return app => {
    app.on(['pull_request.opened', 'pull_request.synchronize', 'pull_request.reopened'], async context => {
      const pr = context.payload.pull_request;
      const bumps = await findBumps(context);
      if (!bumps.length) return;
      context.log.info(`PR #${pr.number}: forecasting ${bumps.map(b => `${b.name} ${b.from} -> ${b.to}`).join(', ')}`);

      let outcomes: Outcome[];
      if (bumps.length > MAX_PACKAGES) {
        outcomes = bumps.map(bump => ({ bump, skipped: true }));
      } else {
        const { data } = await context.octokit.rest.repos.downloadTarballArchive(context.repo({ ref: pr.head.sha }));
        const all: SourceFile[] = readTar(Buffer.from(data as ArrayBuffer), isSource);
        outcomes = [];
        for (const bump of bumps) {
          // in a monorepo, a workspace's dependency is used by that workspace's code
          const folder = folderOf(bump.manifest);
          const files = folder ? all.filter(f => f.path.startsWith(folder)) : all;
          try {
            outcomes.push({ bump, report: await predict({ pkg: bump.name, from: bump.from, to: bump.to, files, ai: options.ai }) });
          } catch (e) {
            context.log.warn(`forecast for ${bump.name} failed: ${(e as Error).message}`);
            outcomes.push({ bump, error: (e as Error).message });
          }
        }
      }
      await upsertComment(context, renderComment(outcomes, pr.head.sha));
    });
  };
}

export default createApp({ ai: process.env.UPGRADE_FORECAST_AI === 'on' });
