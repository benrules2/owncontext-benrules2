import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_SCOPES, httpFixture } from './support/http';
import { READ_LOG_PREFIX, recent, type ReadLogEntry } from '../src/read-log';
import { note } from '../src/notes';

const POLICY = `version: 1
default: private
tiers:
  open: [AGENTS.md, me/preferences.md, topics/]
  personal: [me/]
  sealed: [people/, topics/sealed.md]
`;
const HIDDEN = ['me/profile.md', 'data/private.md', 'people/sam.md', 'topics/sealed.md'];

function tiered(overrides = {}) {
  const f = httpFixture(overrides);
  f.repository.set('access.yaml', POLICY);
  const write = (path: string) => f.repository.set(path, note({ name: path, description: `about ${path}` }, `- [stated] marker in ${path}`, '2026-10-12'));
  for (const path of ['topics/open.md', 'topics/sealed.md', 'me/profile.md', 'me/preferences.md', 'me/values.md', 'people/sam.md', 'data/private.md', 'areas/private.md']) write(path);
  const log = async () => (await recent(f.env.OAUTH_KV, 100)).entries;
  return { ...f, log };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('trust tiers over the production HTTP entry', () => {
  it('grants the open tier by default, even when the client asks for every scope', async () => {
    const f = tiered();
    const asked = `${ALL_SCOPES} owncontext:read:personal owncontext:read:private`;
    const { access_token, scope } = await f.connect({ scope: asked, tokenFields: { scope: asked } });
    expect(scope).not.toMatch(/personal|private/);
    expect((await f.call(access_token, 'read', { path: 'topics/open.md' })).body.result?.isError).not.toBe(true);
    for (const path of HIDDEN) expect((await f.call(access_token, 'read', { path })).data, path).toEqual({ status: 404, error: 'file_not_found_or_not_readable' });
  });

  it('answers the same for a hidden note as for one that does not exist', async () => {
    const f = tiered();
    const { access_token } = await f.connect();
    expect((await f.call(access_token, 'read', { path: 'people/sam.md' })).data).toEqual((await f.call(access_token, 'read', { path: 'people/nobody.md' })).data);
  });

  it.each([
    ['open', ['me/preferences.md', 'topics/open.md']],
    ['personal', ['me/preferences.md', 'me/profile.md', 'me/values.md', 'topics/open.md']],
    ['private', ['areas/private.md', 'data/private.md', 'me/preferences.md', 'me/profile.md', 'me/values.md', 'topics/open.md']],
  ])('shows the %s tier only its notes in search, brief and full context', async (tier, visible) => {
    const f = tiered();
    const { access_token } = await f.connect({ fields: { tier } });
    const found = (await f.call(access_token, 'search', { query: 'marker' })).data as { matches: { path: string }[] };
    expect([...new Set(found.matches.map(hit => hit.path))].sort()).toEqual(visible);
    for (const mode of ['brief', 'full']) {
      const result = await f.call(access_token, 'get_context', { mode });
      expect(result.body.result?.isError).not.toBe(true);
      const text = JSON.stringify(result.data);
      for (const path of [...HIDDEN, 'areas/private.md', 'access.yaml']) if (!visible.includes(path)) expect(text, `${mode} ${path}`).not.toContain(path);
    }
  });

  it('keeps the tier across a refresh that asks for more', async () => {
    const f = tiered();
    const credentials = await f.connect({ fields: { tier: 'personal' } });
    const next = await (await f.refresh(credentials, { scope: 'owncontext:read owncontext:read:private owncontext:read:personal' })).json() as { access_token: string; scope: string };
    expect(next.scope).not.toContain('private');
    expect((await f.call(next.access_token, 'read', { path: 'data/private.md' })).data).toMatchObject({ status: 404 });
  });

  it('refuses writes above the tier, whether or not the note exists, and never exposes the policy', async () => {
    const f = tiered();
    const { access_token } = await f.connect({ write: true });
    for (const path of ['people/sam.md', 'people/new.md', 'me/profile.md']) {
      const fact = await f.call(access_token, 'remember', { path, fact: 'x', source: 'stated' });
      expect(fact.data, path).toEqual({ status: 403, error: 'path_not_granted' });
    }
    expect((await f.call(access_token, 'update_note', { path: 'people/sam.md', name: 'a', description: 'b', body: 'c', expected_sha: null })).data)
      .toEqual({ status: 403, error: 'path_not_granted' });
    expect((await f.call(access_token, 'update_note', { path: 'access.yaml', name: 'a', description: 'b', body: 'c', expected_sha: null })).body.result?.isError).toBe(true);
    expect((await f.call(access_token, 'read', { path: 'access.yaml' })).body.result?.isError).toBe(true);
    expect(f.repository.commits).toBe(0);
    expect((await f.call(access_token, 'remember', { path: 'topics/open.md', fact: 'x', source: 'stated' })).data).toMatchObject({ unchanged: false });
  });

  it('rejects an unknown tier on the consent form', async () => {
    const f = tiered();
    expect((await f.approve(await f.begin(), { tier: 'sealed' })).status).toBe(400);
  });
});

describe('read log', () => {
  it('records who read which notes, newest first, without telling the client about refusals', async () => {
    const f = tiered();
    const { access_token, clientId } = await f.connect({ fields: { label: 'Claude on my laptop' } });
    vi.useFakeTimers({ now: Date.now() + 1000, toFake: ['Date'] });
    for (const [tool, args] of [['read', { path: 'topics/open.md' }], ['search', { query: 'marker' }], ['read', { path: 'people/sam.md' }], ['read', { path: 'people/nobody.md' }]] as const) {
      await f.call(access_token, tool, args);
      vi.advanceTimersByTime(10);
    }
    vi.useRealTimers();
    const entries = await f.log();
    const common = { client_id: clientId, label: 'Claude on my laptop', tier: 'open' as const };
    expect(entries.map(({ at, ...entry }) => { expect(at).toMatch(/Z$/); return entry; })).toEqual([
      { ...common, tool: 'read', status: 404, files: ['people/nobody.md'] },
      { ...common, tool: 'read', status: 404, files: ['people/sam.md'], withheld: true },
      { ...common, tool: 'search', status: 200, query: 'marker', files: ['me/preferences.md', 'topics/open.md'] },
      { ...common, tool: 'read', status: 200, files: ['topics/open.md'] },
    ] satisfies Omit<ReadLogEntry, 'at'>[]);
    expect([...f.kv.records].filter(([key]) => key.startsWith(READ_LOG_PREFIX)).map(([, value]) => value).join()).not.toContain('marker in');
  });

  it('records every note whose text or description full context returned', async () => {
    const f = tiered();
    const { access_token } = await f.connect({ fields: { tier: 'personal' } });
    await f.call(access_token, 'get_context', { mode: 'full' });
    expect((await f.log())[0].files.sort()).toEqual(['AGENTS.md', 'me/preferences.md', 'me/profile.md', 'me/values.md', 'topics/open.md']);
  });

  it('withholds the note when the read cannot be logged, but reports a finished write', async () => {
    const f = tiered();
    const { access_token } = await f.connect({ write: true });
    const put = f.kv.put.bind(f.kv);
    f.kv.put = async (key, value) => { if (key.startsWith(READ_LOG_PREFIX)) throw new Error('quota'); return put(key, value); };
    const read = await f.call(access_token, 'read', { path: 'topics/open.md' });
    expect(read.data).toEqual({ status: 503, error: 'read_log_unavailable' });
    expect((await f.call(access_token, 'remember', { path: 'topics/open.md', fact: 'x', source: 'stated' })).data).toMatchObject({ unchanged: false });
  });
});
