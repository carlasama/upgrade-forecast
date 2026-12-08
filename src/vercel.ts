// The GitHub App as one serverless function (Vercel): GitHub posts webhooks to /api/github/webhooks.
// Credentials come from the environment, as with `npm run app`: APP_ID, PRIVATE_KEY, WEBHOOK_SECRET
// (and UPGRADE_FORECAST_AI=on plus ANTHROPIC_API_KEY to let Claude read the notes).
// Bundled by `npm run bundle` into api/github/webhooks.js, the file Vercel deploys; a test keeps it in sync.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createNodeMiddleware, createProbot } from 'probot';
import app from './app.ts';

const middleware = await createNodeMiddleware(app, { probot: createProbot(), webhooksPath: '/api/github/webhooks' });

export default function handler(req: IncomingMessage, res: ServerResponse) {
  return middleware(req, res, () => {
    res.statusCode = 404;
    res.end('Not found');
  });
}
