import { join, resolve } from 'node:path';
import type { Env } from '../env';
import { MemoryGitHub, readTemplate } from './demo';
import { serveWorker } from './http';
import { SqliteKv } from './kv';

export async function main(root: string, args: string[] = process.argv.slice(2)) {
  const option = (name: string) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
  const port = Number(option('--port') ?? 8788);
  const folder = option('--notes');
  if (args.length % 2 || args.some((arg, index) => index % 2 === 0 && !['--port', '--notes'].includes(arg)) || !Number.isInteger(port))
    throw new Error('Usage: npm run local -- [--notes FOLDER] [--port 8788]');
  const files = await readTemplate(folder ? resolve(folder) : join(root, 'templates/knowledge'));
  const github = new MemoryGitHub(Object.fromEntries(Object.entries(files).filter(([path]) => !path.split('/').some(part => part.startsWith('.')))));
  const origin = `http://localhost:${port}`;
  const env = { OAUTH_KV: new SqliteKv(':memory:'), GITHUB_CLIENT_ID: 'local', GITHUB_CLIENT_SECRET: crypto.randomUUID(),
    OWNCONTEXT_GITHUB_TOKEN: 'local', GITHUB_OWNER: 'sample-user', GITHUB_REPO: 'sample-notes', ALLOWED_GITHUB_LOGIN: 'sample-user',
    ALLOWED_GITHUB_ID: '1', TIMEZONE: Intl.DateTimeFormat().resolvedOptions().timeZone } as unknown as Env;

  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'local', token_type: 'bearer', scope: '' });
    if (url === 'https://api.github.com/user') return Response.json({ id: 1, login: 'sample-user' });
    if (url.startsWith('https://api.github.com/')) return github.fetch(input, init);
    throw new Error('Local mode has no network access.');
  };

  await serveWorker(env, origin, port, response => {
    const location = response.headers.get('Location');
    if (!location?.startsWith('https://github.com/login/oauth/authorize?')) return response;
    const query = new URL(location).searchParams;
    const headers = new Headers(response.headers);
    headers.set('Location', `${query.get('redirect_uri')}?${new URLSearchParams({ code: 'local', state: query.get('state')! })}`);
    return new Response(null, { status: response.status, headers });
  });
  console.log(`Serving ${folder ? resolve(folder) : 'the sample notes'} at ${origin}/mcp`);
  console.log(`Connect Claude Code:  claude mcp add --transport http owncontext ${origin}/mcp   then run /mcp to sign in`);
  console.log(`See who read what:    ${origin}/owner`);
  console.log('GitHub sign-in is skipped, so anyone using this computer can approve access. Edits, connections and the log are kept in memory and lost when this stops.');
}
