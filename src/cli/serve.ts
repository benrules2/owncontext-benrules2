import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ConfigurationError, loadConfig, type Env } from '../env';
import { serveWorker } from './http';
import { SqliteKv } from './kv';

/** The public address: HTTPS, because sign-in cookies and tokens must not travel in the clear. */
export function publicOrigin(value: string | undefined): string {
  let url: URL | undefined;
  try { url = new URL(value ?? ''); } catch { /* reported below */ }
  if (url?.protocol !== 'https:' || url.origin !== value) throw new ConfigurationError('PUBLIC_ORIGIN', 'must look like https://context.example.com, with no path');
  return url.origin;
}

/** Like SSH, refuse a key that other accounts on this machine could read. */
function privateKey(file: string | undefined): string | undefined {
  if (!file) return undefined;
  let mode: number, key: string;
  try { mode = statSync(file).mode; key = readFileSync(file, 'utf8'); }
  catch { throw new ConfigurationError('GITHUB_APP_PRIVATE_KEY_FILE', 'must be a readable file'); }
  if (mode & 0o077) throw new ConfigurationError('GITHUB_APP_PRIVATE_KEY_FILE', 'must be readable only by you (chmod 600)');
  return key;
}

export async function startServer(settings: Record<string, string | undefined>, dataDirectory: string) {
  const origin = publicOrigin(settings.PUBLIC_ORIGIN);
  const port = Number(settings.PORT || 8788);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigurationError('PORT', 'must be a port number');
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const file = join(dataDirectory, 'connections.sqlite');
  const kv = new SqliteKv(file);
  chmodSync(file, 0o600);
  const text = (name: string) => settings[name] || undefined;
  const env = { OAUTH_KV: kv, GITHUB_CLIENT_ID: text('GITHUB_CLIENT_ID'), GITHUB_CLIENT_SECRET: text('GITHUB_CLIENT_SECRET'),
    OWNCONTEXT_GITHUB_TOKEN: text('OWNCONTEXT_GITHUB_TOKEN'),
    GITHUB_APP_PRIVATE_KEY: privateKey(text('GITHUB_APP_PRIVATE_KEY_FILE')), GITHUB_OWNER: text('GITHUB_OWNER'), GITHUB_REPO: text('GITHUB_REPO'),
    ALLOWED_GITHUB_LOGIN: text('ALLOWED_GITHUB_LOGIN'), ALLOWED_GITHUB_ID: text('ALLOWED_GITHUB_ID'),
    TIMEZONE: text('TIMEZONE'), LOCALE: text('LOCALE'), ENABLED_TOOLS: text('ENABLED_TOOLS') } as unknown as Env;
  try {
    loadConfig(env);
    return { origin, kv, server: await serveWorker(env, origin, port) };
  } catch (error) { kv.close(); throw error; }
}

export async function main(root: string) {
  const file = join(root, '.env');
  if (existsSync(file)) process.loadEnvFile(file);
  const data = resolve(root, process.env.DATA_DIR || '.owncontext/server');
  const { origin, server } = await startServer(process.env, data);
  const address = server.address();
  console.log(`Listening on 127.0.0.1:${typeof address === 'object' && address ? address.port : ''} for ${origin}`);
  console.log(`Connect AIs to:     ${origin}/mcp`);
  console.log(`See who read what:  ${origin}/owner`);
}
