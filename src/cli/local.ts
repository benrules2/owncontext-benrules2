import { createServer, type IncomingMessage } from 'node:http';
import { join, resolve } from 'node:path';
import worker from '../index';
import type { Env } from '../env';
import { MemoryGitHub, readTemplate } from './demo';

/** Workers KV in memory: sorted, paged listing and expiry. */
class LocalKv {
  private records = new Map<string, { value: string; expires: number }>();
  private live(key: string) {
    const record = this.records.get(key);
    if (record && record.expires <= Date.now()) { this.records.delete(key); return undefined; }
    return record?.value;
  }
  async get(key: string, options?: string | { type?: string }) {
    const value = this.live(key);
    if (value === undefined) return null;
    return (typeof options === 'string' ? options : options?.type) === 'json' ? JSON.parse(value) : value;
  }
  async put(key: string, value: string, options: { expirationTtl?: number; expiration?: number } = {}) {
    const expires = options.expirationTtl ? Date.now() + options.expirationTtl * 1000 : options.expiration ? options.expiration * 1000 : Infinity;
    this.records.set(key, { value, expires });
  }
  async delete(key: string) { this.records.delete(key); }
  async list({ prefix = '', limit = 1000, cursor = '0' }: { prefix?: string; limit?: number; cursor?: string } = {}) {
    const names = [...this.records.keys()].filter(key => key.startsWith(prefix) && this.live(key) !== undefined).sort();
    const start = Number(cursor); const end = start + limit;
    const page = { keys: names.slice(start, end).map(name => ({ name })), cacheStatus: null };
    return end < names.length ? { ...page, list_complete: false, cursor: String(end) } : { ...page, list_complete: true };
  }
}

async function body(incoming: IncomingMessage): Promise<Buffer | undefined> {
  if (incoming.method === 'GET' || incoming.method === 'HEAD') return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export async function main(root: string, args: string[] = process.argv.slice(2)) {
  const option = (name: string) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
  const port = Number(option('--port') ?? 8788);
  const folder = option('--notes');
  if (args.length % 2 || args.some((arg, index) => index % 2 === 0 && !['--port', '--notes'].includes(arg)) || !Number.isInteger(port))
    throw new Error('Usage: npm run local -- [--notes FOLDER] [--port 8788]');
  const files = await readTemplate(folder ? resolve(folder) : join(root, 'templates/knowledge'));
  const github = new MemoryGitHub(Object.fromEntries(Object.entries(files).filter(([path]) => !path.split('/').some(part => part.startsWith('.')))));
  const origin = `http://localhost:${port}`;
  const env = { OAUTH_KV: new LocalKv(), GITHUB_CLIENT_ID: 'local', GITHUB_CLIENT_SECRET: crypto.randomUUID(),
    OWNCONTEXT_GITHUB_TOKEN: 'local', GITHUB_OWNER: 'sample-user', GITHUB_REPO: 'sample-notes', ALLOWED_GITHUB_LOGIN: 'sample-user',
    ALLOWED_GITHUB_ID: '1', TIMEZONE: Intl.DateTimeFormat().resolvedOptions().timeZone } as unknown as Env;

  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'local', token_type: 'bearer', scope: '' });
    if (url === 'https://api.github.com/user') return Response.json({ id: 1, login: 'sample-user' });
    if (url.startsWith('https://api.github.com/')) return github.fetch(input, init);
    throw new Error('Local mode has no network access.');
  };

  createServer(async (incoming, outgoing) => {
    try {
      // Refuse other host names, so a web page cannot reach this server by pointing its own domain at it.
      if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(incoming.headers.host ?? '')) { outgoing.writeHead(403).end(); return; }
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      const request = new Request(new URL(incoming.url ?? '/', `http://${incoming.headers.host}`), { method: incoming.method, headers, body: await body(incoming) });
      const response = await worker.fetch(request as Parameters<typeof worker.fetch>[0], env,
        { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);
      response.headers.forEach((value, name) => { if (name !== 'set-cookie') outgoing.setHeader(name, value); });
      const cookies = response.headers.getSetCookie();
      if (cookies.length) outgoing.setHeader('Set-Cookie', cookies);
      const location = response.headers.get('Location');
      if (location?.startsWith('https://github.com/login/oauth/authorize?')) {
        const query = new URL(location).searchParams;
        outgoing.setHeader('Location', `${query.get('redirect_uri')}?${new URLSearchParams({ code: 'local', state: query.get('state')! })}`);
      }
      outgoing.writeHead(response.status);
      if (response.body) for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) outgoing.write(chunk);
      outgoing.end();
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'Request failed.');
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    }
  }).listen(port, '127.0.0.1', () => {
    console.log(`Serving ${folder ? resolve(folder) : 'the sample notes'} at ${origin}/mcp`);
    console.log(`Connect Claude Code:  claude mcp add --transport http owncontext ${origin}/mcp   then run /mcp to sign in`);
    console.log(`See who read what:    ${origin}/owner`);
    console.log('GitHub sign-in is skipped, so anyone using this computer can approve access. Edits, connections and the log are kept in memory and lost when this stops.');
  });
}
