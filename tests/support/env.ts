import type { Env } from '../../src/env';

export class MemoryKv {
  records = new Map<string, string>();
  async get(key: string, options?: string | { type?: string }): Promise<unknown> {
    const value = this.records.get(key);
    if (value === undefined) return null;
    return (typeof options === 'string' ? options : options?.type) === 'json' ? JSON.parse(value) : value;
  }
  async put(key: string, value: string): Promise<void> { this.records.set(key, value); }
  async delete(key: string): Promise<void> { this.records.delete(key); }
  /** Sorted by key and paged, as Workers KV does it. */
  async list(options: { prefix?: string; limit?: number; cursor?: string } = {}) {
    const names = [...this.records.keys()].filter(name => name.startsWith(options.prefix ?? '')).sort();
    const start = Number(options.cursor ?? 0); const end = start + (options.limit ?? 1000);
    const page = { keys: names.slice(start, end).map(name => ({ name })), cacheStatus: null };
    return end < names.length ? { ...page, list_complete: false, cursor: String(end) } : { ...page, list_complete: true };
  }
}

export function fixtureEnv(overrides: Partial<Env> = {}): Env {
  return {
    OAUTH_KV: { get: async () => null, put: async () => {}, delete: async () => {},
      list: async () => ({ keys: [], list_complete: true, cacheStatus: null }) } as unknown as KVNamespace,
    GITHUB_CLIENT_ID: 'fixture-client', GITHUB_CLIENT_SECRET: 'fixture-secret',
    OWNCONTEXT_GITHUB_TOKEN: 'fixture-repository-token',
    GITHUB_OWNER: 'sample-user', GITHUB_REPO: 'sample-notes',
    ALLOWED_GITHUB_LOGIN: 'sample-user', ALLOWED_GITHUB_ID: '12345678',
    ...overrides,
  };
}
