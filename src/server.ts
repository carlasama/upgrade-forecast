// Starts the GitHub App. First run without APP_ID opens the setup page on http://localhost:3000, which registers the
// app on GitHub from app.yml and writes the credentials to .env (Probot's manifest flow).
import { run } from 'probot';
import app from './app.ts';

run(app);
