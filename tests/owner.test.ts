import { afterEach, describe, expect, it, vi } from 'vitest';
import { ORIGIN, cookie, httpFixture } from './support/http';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function owner() {
  const f = httpFixture();
  const get = (path: string, cookies = '') => f.send(new Request(`${ORIGIN}${path}`, { headers: { Cookie: cookies } }));
  async function signIn() {
    const login = await get('/owner/login');
    const github = new URL(login.headers.get('Location')!);
    expect(github.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/callback/owner`);
    const back = await get(`/callback/owner?code=x&state=${github.searchParams.get('state')}`, cookie(login));
    return { login, back, session: back.status === 302 ? cookie(back) : '' };
  }
  return { ...f, get, signIn };
}

describe('owner page', () => {
  it('shows nothing personal before sign-in', async () => {
    const f = owner();
    const { access_token } = await f.connect({ fields: { label: 'Secret client' } });
    await f.call(access_token, 'read', { path: 'me/profile.md' });
    const before = f.upstream.mock.calls.length;
    const html = await (await f.get('/owner')).text();
    expect(html).toContain('Sign in with GitHub');
    expect(html).not.toMatch(/Secret client|me\/profile/);
    expect(f.upstream).toHaveBeenCalledTimes(before);
  });

  it('lists connections and activity, escaping names, then disconnects one for good', async () => {
    const f = owner();
    const credentials = await f.connect({ fields: { label: '<script>x</script>', tier: 'personal' } });
    await f.call(credentials.access_token, 'search', { query: '<b>Synthetic' });
    const { session } = await f.signIn();
    const page = await f.get('/owner', session);
    expect(page.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(page.headers.get('Cache-Control')).toBe('no-store');
    const html = await page.text();
    expect(html).not.toMatch(/<script>|<b>/);
    expect(html).toContain('&#60;script&#62;');
    const grant = /name="grant" value="([^"]+)"/.exec(html)![1];
    const headers = { Cookie: session, Origin: ORIGIN };
    expect((await f.postForm('/owner/disconnect', { grant }, { Cookie: session })).status).toBe(403);
    expect((await f.postForm('/owner/disconnect', { grant }, { Cookie: session, Origin: 'https://attacker.example' })).status).toBe(403);
    expect((await f.postForm('/owner/disconnect', { grant }, { Origin: ORIGIN })).status).toBe(401);
    expect((await f.postForm('/owner/disconnect', { grant: 'other' }, headers)).status).toBe(404);
    expect((await f.rpc(credentials.access_token, 'tools/list')).response.status).toBe(200);
    expect((await f.postForm('/owner/disconnect', { grant }, headers)).status).toBe(303);
    const denied = await f.send(new Request(`${ORIGIN}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${credentials.access_token}` } }));
    expect(denied.status).toBe(401);
    expect((await f.refresh(credentials)).status).toBe(400);
  });

  it('refuses other GitHub accounts, forged or expired sessions, and a replayed login state', async () => {
    const f = owner();
    const { session, login } = await f.signIn();
    const [name, value] = session.split('; ')[0].split(/=(.*)/s);
    const [payload, signature] = value.split('.');
    const forged = Buffer.from(Buffer.from(payload, 'base64url').toString().replace('"expires":', '"expires":9')).toString('base64url');
    for (const bad of [`${name}=${forged}.${signature}`, `${name}=${payload}`, `${name}=${cookie(login).split(/=(.*)/s)[1]}`])
      expect(await (await f.get('/owner', bad)).text()).toContain('Sign in with GitHub');
    expect((await f.get('/callback/owner?code=x&state=wrong', cookie(login))).status).toBe(400);
    expect((await f.get('/callback/owner?code=x&state=wrong')).status).toBe(400);
    vi.useFakeTimers({ now: Date.now() + 3_601_000, toFake: ['Date'] });
    expect(await (await f.get('/owner', session)).text()).toContain('Sign in with GitHub');
    vi.useRealTimers();
    const normal = f.upstream.getMockImplementation()!;
    f.upstream.mockImplementation(async (input, init) => String(input) === 'https://api.github.com/user'
      ? Response.json({ id: 999, login: 'someone-else' }) : normal(input, init));
    expect((await f.signIn()).back.status).toBe(403);
  });

  it('still lets the owner disconnect when the policy is broken, and explains why reads fail', async () => {
    const f = owner();
    await f.connect();
    f.repository.set('access.yaml', 'nonsense');
    const html = await (await f.get('/owner', (await f.signIn()).session)).text();
    expect(html).toContain('has a mistake in it');
    expect(html).toContain('/owner/disconnect');
  });
});
