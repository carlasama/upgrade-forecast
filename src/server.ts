// Starts the GitHub App. First run without APP_ID opens the setup page on http://localhost:3000, which registers the
// app on GitHub from app.yml and writes the credentials to .env (Probot's manifest flow).
//
// In development GitHub can't reach localhost, so webhooks go through a public smee.io channel that forwards them
// here. Probot would load smee-client with npx, which only works when the app is started by npx, so it is passed in.
// In production (NODE_ENV=production) no proxy is used: the app's webhook URL points at the deployed server.
import { run } from 'probot';
import { SmeeClient } from 'smee-client';
import app from './app.ts';

run(app, {
  SmeeClient,
  loadSmeeClient: async () => ({ SmeeClient }),
});
