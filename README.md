# Upgrade Forecast

Before you merge a dependency upgrade, see what it breaks **in your code**.

Upgrade Forecast reads the release notes between the version you have and the one you are moving to,
pulls out the breaking changes, and points to the lines of your project that call the APIs they touch.

It runs as a command line tool, and as a GitHub App (deployed on Vercel) that comments on upgrade pull requests.

Illustrative output (made-up package):

```
$ npx tsx src/cli.ts date-lib --to 3.0.0

## Upgrade forecast: `date-lib` 2.4.1 → 3.0.0

**Risk: 🔴 High** · major bump · 14 use(s) in 6 file(s)

### What breaks here

**3.0.0** · removed · Removed `legacyParse()`; use `parse()` instead.
- `src/orders/import.ts:42` `const d = legacyParse(row.date)`
- `src/reports/month.ts:17` `legacyParse(input)`
```

The same Markdown is meant to become a pull request comment when Dependabot or Renovate opens an upgrade PR.

## How it works

1. **Versions.** The current version comes from `node_modules`, or from the range in `package.json`. The target is the latest on npm, or `--to`.
2. **Release notes.** GitHub Releases for every version in range; the changelog (root or `packages/<name>/` in monorepos) fills
   the releases that only say "see CHANGELOG.md". Prereleases are skipped unless the target is one.
3. **Breaking changes.** Two extractors return the same shape:
   - a keyword heuristic, offline and free, that reads "Breaking" sections and skips conventional *Fixes / Features / Chores* sections;
   - `--ai`: Claude reads the notes and returns structured changes (kind, affected API names, migration hint).
4. **Your code.** A scanner finds imports and requires of the package (named, default, namespace, subpaths, dynamic `import()`)
   and the members read from them (`_.get`, `axios.create`).
5. **Forecast.** Matching and scoring are deterministic in both modes: Claude only reads, it never decides the risk.

| Risk | When |
| --- | --- |
| 🔴 High | A removed, renamed or re-signed API is called by the project |
| 🟠 Medium | A deprecation or behavior change touches a used API, or a major upgrade lists breaking changes that name nothing used here |
| ⚪ Unknown | A major release in range has no notes to read |
| 🟢 Low | Nothing listed touches the project, or the package is not imported |

## Use

```
npm install
npx tsx src/cli.ts <package> [--to <version>] [--dir <project>] [--ai] [--json]
npx tsx src/cli.ts <package> --notes CHANGELOG.md --from 2.0.0    # offline, from a local changelog
```

Exit codes: `0` low or unknown, `1` medium, `2` high, `3` error, so it works as a CI gate.

- `GITHUB_TOKEN` (optional) raises the GitHub API rate limit.
- `--ai` uses Claude Opus 5.5 with structured output. Sign in with `ant auth login`, or set `ANTHROPIC_API_KEY`.

## GitHub App

When a pull request changes `package.json` or `package-lock.json` (Dependabot, Renovate, or by hand), the app
forecasts each upgraded direct dependency against the code at the PR's head commit and keeps **one** comment
up to date: a summary table, then each forecast, opened when the risk is high. Monorepos: a workspace's
dependency is checked against that workspace's code.

```
npm run app        # first run: open http://localhost:3000 to register the app on GitHub (writes .env)
```

Probot's setup flow registers the app from `app.yml` and creates a Smee proxy for webhooks in development.
Probot 14 does not send permissions from `app.yml`, so after registering, open the app's settings on GitHub
(**Permissions & events**) and set **Contents: Read-only**, **Issues: Read and write**, **Pull requests: Read and write**,
and subscribe to the **Pull request** event. Then install it on the repositories to watch. Set `UPGRADE_FORECAST_AI=on`, with Anthropic credentials on the
server, to let Claude read the notes. The code is read from the commit's archive in memory; nothing is cloned or stored.

### Deploy (Vercel)

The app also runs as one serverless function, `api/github/webhooks.js`, bundled from `src/vercel.ts` by
`npm run bundle` (`npm test` fails if the committed bundle is out of date).

1. `npx vercel deploy --prod` from this folder, after `npx vercel login`.
2. Add the variables from `.env` to the Vercel project: `APP_ID`, `PRIVATE_KEY`, `WEBHOOK_SECRET`
   (optionally `UPGRADE_FORECAST_AI=on` and `ANTHROPIC_API_KEY`), then deploy again.
3. In the app's settings on GitHub, set the **Webhook URL** to `https://<project>.vercel.app/api/github/webhooks`.

The function answers when the forecast is done (a few seconds per package, up to the 300 s set in `vercel.json`; with Claude reading the notes it can take a minute or two).

## Limits

Matching is by name. A hit means the code calls that API, not that it will fail; a change that names no API (a new Node
requirement, a changed default) is listed but not tied to a line. The scanner reads source with regular expressions,
not a type checker: re-exports and aliases passed between files are not followed.

## Develop

```
npm test           # node:test, offline
npm run typecheck
```

## Roadmap

- [x] Local engine: notes, scanner, heuristic and Claude extractors, Markdown and JSON reports
- [x] GitHub App (Probot): comment on Dependabot and Renovate pull requests
- [x] Serverless webhook handler for Vercel
- [ ] Dashboard (Next.js + Postgres): forecast history per repository, and how often each forecast was right
