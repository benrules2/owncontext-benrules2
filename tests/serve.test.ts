import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { publicOrigin, startServer } from '../src/cli/serve';
import { SqliteKv } from '../src/cli/kv';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const step of cleanup.splice(0).reverse()) step(); });
function folder() { const path = mkdtempSync(join(tmpdir(), 'owncontext-')); cleanup.push(() => rmSync(path, { recursive: true, force: true })); return path; }

const settings = { PUBLIC_ORIGIN: 'https://context.example.com', PORT: '0', GITHUB_CLIENT_ID: 'fixture', GITHUB_CLIENT_SECRET: 'fixture',
  OWNCONTEXT_GITHUB_TOKEN: 'fixture', GITHUB_OWNER: 'sample-user', GITHUB_REPO: 'sample-notes', ALLOWED_GITHUB_LOGIN: 'sample-user', ALLOWED_GITHUB_ID: '1' };

async function started(data = folder()) {
  const { server, kv } = await startServer(settings, data);
  let open = true;
  const stop = () => { if (open) { open = false; server.closeAllConnections(); server.close(); kv.close(); } };
  cleanup.push(stop);
  const port = (server.address() as AddressInfo).port;
  const call = (path: string, options: { method?: string; host?: string; body?: string } = {}) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: { Host: options.host ?? 'context.example.com', 'Content-Type': 'application/json' } }, response => {
      let text = ''; response.on('data', chunk => { text += chunk; }); response.on('end', () => resolve({ status: response.statusCode!, text }));
    });
    outgoing.on('error', reject); outgoing.end(options.body);
  });
  return { call, stop, data, server };
}

describe('self-hosted server', () => {
  it('advertises the public address, listens locally and refuses other hosts', async () => {
    const { call, server } = await started();
    expect((server.address() as AddressInfo).address).toBe('127.0.0.1');
    expect(JSON.parse((await call('/.well-known/oauth-authorization-server')).text).issuer).toBe('https://context.example.com');
    expect((await call('/owner')).text).toContain('Sign in with GitHub');
    expect((await call('/mcp', { method: 'POST', body: '{}' })).status).toBe(401);
    for (const host of ['localhost', 'attacker.example']) expect((await call('/owner', { host })).status).toBe(403);
  });

  it('keeps connections across a restart in a file only the owner can read', async () => {
    const first = await started();
    const registered = await first.call('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'Synthetic', redirect_uris: ['https://client.example/callback'], token_endpoint_auth_method: 'none' }) });
    expect(registered.status).toBe(201);
    const id = JSON.parse(registered.text).client_id as string;
    first.stop();
    expect(statSync(join(first.data, 'connections.sqlite')).mode & 0o777).toBe(0o600);
    const again = await started(first.data);
    const query = new URLSearchParams({ client_id: id, response_type: 'code', redirect_uri: 'https://client.example/callback', state: 's', resource: 'https://context.example.com/mcp', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' });
    expect((await again.call(`/authorize?${query}`)).text).toContain('Connect Synthetic');
  });

  it('refuses to start with missing settings or an address that is not plain HTTPS', async () => {
    await expect(startServer({ ...settings, ALLOWED_GITHUB_ID: '' }, folder())).rejects.toThrow('ALLOWED_GITHUB_ID');
    for (const value of [undefined, 'http://context.example.com', 'https://context.example.com/', 'context.example.com']) expect(() => publicOrigin(value)).toThrow('PUBLIC_ORIGIN');
  });
});

describe('SQLite stand-in for Workers KV', () => {
  it('lists by prefix in order, pages without gaps and drops expired entries', async () => {
    let now = 1000;
    const kv = new SqliteKv(':memory:', () => now);
    cleanup.push(() => kv.close());
    for (const name of ['log:3', 'log:1', 'log:2', 'logs', 'other']) await kv.put(name, '{"a":1}');
    await kv.put('log:0', 'soon', { expirationTtl: 60 });
    const first = await kv.list({ prefix: 'log:', limit: 2 });
    expect(first.keys.map(key => key.name)).toEqual(['log:0', 'log:1']);
    now += 60_000;
    expect(await kv.get('log:0')).toBeNull();
    const rest = await kv.list({ prefix: 'log:', limit: 2, cursor: 'cursor' in first ? first.cursor : '' });
    expect(rest).toMatchObject({ keys: [{ name: 'log:2' }, { name: 'log:3' }], list_complete: true });
    expect(await kv.get('log:1', 'json')).toEqual({ a: 1 });
  });
});
