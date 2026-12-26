import { DatabaseSync } from 'node:sqlite';

/** The parts of Workers KV this server uses, kept in SQLite: sorted, paged listing and expiry. */
export class SqliteKv {
  private db: DatabaseSync;
  constructor(file: string, private now: () => number = Date.now) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS kv (name TEXT PRIMARY KEY, value TEXT NOT NULL, expires REAL) WITHOUT ROWID');
  }
  private purge() { this.db.prepare('DELETE FROM kv WHERE expires <= ?').run(this.now()); }

  async get(key: string, options?: string | { type?: string }) {
    const row = this.db.prepare('SELECT value FROM kv WHERE name = ? AND (expires IS NULL OR expires > ?)').get(key, this.now());
    if (!row) return null;
    const value = String(row.value);
    return (typeof options === 'string' ? options : options?.type) === 'json' ? JSON.parse(value) : value;
  }
  async put(key: string, value: string, options: { expirationTtl?: number; expiration?: number } = {}) {
    if (typeof value !== 'string') throw new TypeError('Only text values are supported.');
    this.purge();
    const expires = options.expirationTtl ? this.now() + options.expirationTtl * 1000 : options.expiration ? options.expiration * 1000 : null;
    this.db.prepare('INSERT OR REPLACE INTO kv (name, value, expires) VALUES (?, ?, ?)').run(key, value, expires);
  }
  async delete(key: string) { this.db.prepare('DELETE FROM kv WHERE name = ?').run(key); }
  /** The cursor is the last name returned, so entries added between pages never repeat or skip others. */
  async list({ prefix = '', limit = 1000, cursor = '' }: { prefix?: string; limit?: number; cursor?: string } = {}) {
    const rows = this.db.prepare('SELECT name FROM kv WHERE substr(name, 1, length(?1)) = ?1 AND name > ?2 AND (expires IS NULL OR expires > ?3) ORDER BY name LIMIT ?4')
      .all(prefix, cursor, this.now(), limit + 1).map(row => String(row.name));
    const page = { keys: rows.slice(0, limit).map(name => ({ name })), cacheStatus: null };
    return rows.length > limit ? { ...page, list_complete: false, cursor: rows[limit - 1] } : { ...page, list_complete: true };
  }
  close() { this.db.close(); }
}
