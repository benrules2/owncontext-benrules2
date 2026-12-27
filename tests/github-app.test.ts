import { createVerify, generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startServer } from '../src/cli/serve';
import { loadConfig, type Env } from '../src/env';
import { GitHubRepository } from '../src/github';
import { GitHubApp, gitHubApp, repositoryCredential } from '../src/github-app';
import { ownerPage } from '../src/owner-page';
import { fixtureEnv } from './support/env';
import { RepositoryFixture } from './support/repository';
import { ORIGIN, cookie, httpFixture } from './support/http';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pkcs1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function github() {
  const state = { installed: true, minted: 0, ttl: 3600_000, status: 0 };
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (state.status) return new Response('', { status: state.status });
    if (url.endsWith('/app')) return Response.json({ html_url: 'https://github.com/apps/sample-notes' });
    if (url.endsWith('/installation')) return state.installed ? Response.json({ id: 42 }) : new Response('', { status: 404 });
    return Response.json({ token: `short-${++state.minted}`, expires_at: new Date(Date.now() + state.ttl).toISOString() }, { status: 201 });
  }));
  return { state, calls, app: (key = pkcs1) => new GitHubApp('sample-client', key, 'sample-user', 'sample-notes') };
}

describe('GitHub App access', () => {
  it.each([['PKCS#1', pkcs1], ['PKCS#8', pkcs8]])('signs in with a %s key and asks for one repository', async (_name, key) => {
    const { app, calls } = github();
    expect(await app(key).get()).toBe('short-1');
    expect(calls.map(call => call.url)).toEqual(['https://api.github.com/repos/sample-user/sample-notes/installation',
      'https://api.github.com/app/installations/42/access_tokens']);
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ repositories: ['sample-notes'], permissions: { contents: 'write', metadata: 'read' } });
    const jwt = new Headers(calls[0].init.headers).get('Authorization')!.replace('Bearer ', '');
    const [header, payload, signature] = jwt.split('.');
    expect(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, signature, 'base64url')).toBe(true);
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    expect(claims.iss).toBe('sample-client');
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
  });

  it('shares one token between requests and replaces it before it expires', async () => {
    vi.useFakeTimers();
    const { app, state } = github();
    const source = app();
    expect(await Promise.all([source.get(), source.get()])).toEqual(['short-1', 'short-1']);
    vi.advanceTimersByTime(54 * 60_000);
    expect(await source.get()).toBe('short-1');
    vi.advanceTimersByTime(2 * 60_000);
    expect(await source.get()).toBe('short-2');
    expect(state.minted).toBe(2);
  });

  it('works as soon as the owner installs it, and only drops the token that was rejected', async () => {
    const { app, state } = github();
    const source = app();
    state.installed = false;
    await expect(source.get()).rejects.toMatchObject({ status: 503, code: 'github_app_not_installed' });
    state.installed = true;
    expect(await source.get()).toBe('short-1');
    source.reset('older');
    expect(await source.get()).toBe('short-1');
    source.reset('short-1');
    expect(await source.get()).toBe('short-2');
  });

  it.each([[401, 'github_app_key_rejected'], [422, 'github_app_permission_missing'], [500, 'github_app_request_failed']])('explains a %s from GitHub', async (status, code) => {
    const { app, state } = github();
    state.status = status;
    await expect(app().get()).rejects.toMatchObject({ code });
  });

  it('retries once with a new token after a rejection, and stops when uninstalled', async () => {
    const { app, state } = github();
    const notes = new RepositoryFixture(); notes.seedContext();
    let revoked = 'short-1';
    const request = vi.fn<typeof fetch>(async (input, init) =>
      new Headers(init?.headers).get('Authorization') === `Bearer ${revoked}` ? new Response('', { status: 401 }) : notes.fetch(input, init));
    const repository = new GitHubRepository(app(), notes.owner, notes.repo, request, { tier: 'private' });
    expect((await repository.read('me/profile.md'))?.path).toBe('me/profile.md');
    expect(state.minted).toBe(2);
    revoked = 'short-2'; state.installed = false;
    await expect(repository.read('me/profile.md', true)).rejects.toMatchObject({ code: 'github_app_not_installed' });
  });

  it('never retries with a personal access token', async () => {
    const request = vi.fn<typeof fetch>(async () => new Response('', { status: 401 }));
    await expect(new GitHubRepository('fixture-token', 'sample-user', 'sample-notes', request).tree()).rejects.toMatchObject({ status: 401 });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('choosing how to reach the repository', () => {
  const appEnv = (overrides: Partial<Env> = {}) => fixtureEnv({ OWNCONTEXT_GITHUB_TOKEN: undefined, GITHUB_APP_PRIVATE_KEY: pkcs1, ...overrides });

  it('takes a key or a token, not both, and never prints either', () => {
    expect(loadConfig(appEnv())).toMatchObject({ login: 'sample-user' });
    expect(gitHubApp(appEnv())).toBe(gitHubApp(appEnv()));
    expect(gitHubApp(appEnv({ GITHUB_REPO: 'second-notes' }))).not.toBe(gitHubApp(appEnv()));
    expect(repositoryCredential(fixtureEnv())).toBe('fixture-repository-token');
    expect(() => loadConfig(appEnv({ OWNCONTEXT_GITHUB_TOKEN: 'fixture' }))).toThrow('OWNCONTEXT_GITHUB_TOKEN must be removed');
    expect(() => loadConfig(appEnv({ GITHUB_APP_PRIVATE_KEY: 'sensitive-value' }))).toThrow(/^(?!.*sensitive).*GITHUB_APP_PRIVATE_KEY/);
  });

  it('reads the key from a file only its owner can read', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'owncontext-'));
    try {
      const file = join(folder, 'app.pem');
      writeFileSync(file, pkcs1, { mode: 0o600 });
      const settings = { PUBLIC_ORIGIN: 'https://context.example.com', PORT: '0', GITHUB_CLIENT_ID: 'fixture', GITHUB_CLIENT_SECRET: 'fixture', OWNCONTEXT_GITHUB_TOKEN: '',
        GITHUB_APP_PRIVATE_KEY_FILE: file, GITHUB_OWNER: 'sample-user', GITHUB_REPO: 'sample-notes', ALLOWED_GITHUB_LOGIN: 'sample-user', ALLOWED_GITHUB_ID: '1' };
      const { server, kv } = await startServer(settings, folder);
      server.close(); kv.close();
      chmodSync(file, 0o644);
      await expect(startServer(settings, folder)).rejects.toThrow('chmod 600');
      await expect(startServer({ ...settings, GITHUB_APP_PRIVATE_KEY_FILE: join(folder, 'missing') }, folder)).rejects.toThrow('must be a readable file');
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });

  it('offers the owner an Install button until the app is installed', async () => {
    const { app } = github();
    const installUrl = await app().installUrl();
    const html = ownerPage({ connections: [], log: { entries: [] }, timeZone: 'UTC', notes: { error: 'github_app_not_installed', installUrl } });
    expect(html).toContain('href="https://github.com/apps/sample-notes/installations/new"');
    expect(html).toContain('Install on GitHub');
  });

  it('goes from the Install button to a working AI connection without a restart', async () => {
    const f = httpFixture({ OWNCONTEXT_GITHUB_TOKEN: undefined, GITHUB_APP_PRIVATE_KEY: pkcs8 });
    const usual = f.upstream.getMockImplementation()!;
    let installed = false, known = false;
    const tokens = new Set<string | null>();
    f.upstream.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/app')) return known ? Response.json({ html_url: 'https://github.com/apps/sample-notes' }) : new Response('', { status: 404 });
      if (url.endsWith('/installation')) return installed ? Response.json({ id: 42 }) : new Response('', { status: 404 });
      if (url.endsWith('/access_tokens')) return Response.json({ token: 'short', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      if (url.includes('/repos/')) tokens.add(new Headers(init?.headers).get('Authorization'));
      return usual(input, init);
    });
    const login = await f.send(new Request(`${ORIGIN}/owner/login`));
    const state = new URL(login.headers.get('Location')!).searchParams.get('state');
    const back = await f.send(new Request(`${ORIGIN}/callback/owner?code=x&state=${state}`, { headers: { Cookie: cookie(login) } }));
    const page = async () => (await f.send(new Request(`${ORIGIN}/owner`, { headers: { Cookie: cookie(back) } }))).text();
    expect(await page()).toContain('Check its <code>GITHUB_CLIENT_ID</code>');
    known = true;
    expect(await page()).toContain('https://github.com/apps/sample-notes/installations/new');
    const { access_token } = await f.connect({ fields: { tier: 'private' } });
    expect((await f.call(access_token, 'read', { path: 'me/profile.md' })).data).toMatchObject({ status: 503, error: 'github_app_not_installed' });
    installed = true;
    expect(await page()).not.toContain('Install on GitHub');
    expect((await f.call(access_token, 'read', { path: 'me/profile.md' })).data).toMatchObject({ path: 'me/profile.md' });
    expect([...tokens]).toEqual(['Bearer short']);
  });
});
