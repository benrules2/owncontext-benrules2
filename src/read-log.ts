import type { Tier } from './env';

export const READ_LOG_PREFIX = 'readlog:';
export const READ_LOG_DAYS = 90;

/** The AI connection behind a request. `label` is the name the owner chose when approving it. */
export interface Caller { clientId: string; label: string; tier: Tier }

export interface ReadLogEntry {
  at: string;
  client_id: string;
  label: string;
  tier: Tier;
  tool: string;
  status: number;
  /** Notes whose text, excerpt or description was returned, or that were written or asked for. */
  files: string[];
  query?: string;
  /** The note exists but is above this connection's tier. The client is only told it was not found. */
  withheld?: true;
}

/** Keys count down so that a plain KV listing returns the newest entry first. */
export async function record(kv: KVNamespace, entry: ReadLogEntry): Promise<void> {
  const order = String(Number.MAX_SAFE_INTEGER - Date.parse(entry.at)).padStart(16, '0');
  await kv.put(`${READ_LOG_PREFIX}${order}:${crypto.randomUUID()}`, JSON.stringify(entry), { expirationTtl: READ_LOG_DAYS * 86_400 });
}

export async function recent(kv: KVNamespace, limit = 50, cursor?: string): Promise<{ entries: ReadLogEntry[]; cursor?: string }> {
  const page = await kv.list({ prefix: READ_LOG_PREFIX, limit, cursor });
  const entries = await Promise.all(page.keys.map(key => kv.get<ReadLogEntry>(key.name, 'json')));
  return { entries: entries.filter(entry => entry !== null), cursor: page.list_complete ? undefined : page.cursor };
}
