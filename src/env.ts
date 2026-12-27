import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER?: OAuthHelpers;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  /** Repository access is either this token or an installed GitHub App. */
  OWNCONTEXT_GITHUB_TOKEN?: string;
  /** Private key of the GitHub App that GITHUB_CLIENT_ID belongs to. */
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  ALLOWED_GITHUB_LOGIN: string;
  ALLOWED_GITHUB_ID: string;
  BUILD_ID?: string;
  TIMEZONE?: string;
  LOCALE?: string;
  ENABLED_TOOLS?: string;
  COMMITTER_NAME?: string;
  COMMITTER_EMAIL?: string;
}

export interface AuthProps {
  githubId: string;
  githubLogin: string;
  /** The owner's name for this connection, shown in the read log. */
  label?: string;
}

export const READ_SCOPE = 'owncontext:read';
export const WRITE_SCOPE = 'owncontext:write';
export const READ_ONLY_SCOPES = [READ_SCOPE, 'offline_access'];
/** Trust tiers a client can be granted, lowest first. Each one includes those before it. */
export const TIERS = ['open', 'personal', 'private'] as const;
export type Tier = typeof TIERS[number];
/** Plain read access covers the open tier; each higher tier is a separate OAuth scope. */
export const TIER_SCOPES = { personal: 'owncontext:read:personal', private: 'owncontext:read:private' } as const;
export const AUTH_SCOPES = [READ_SCOPE, WRITE_SCOPE, TIER_SCOPES.personal, TIER_SCOPES.private, 'offline_access'];

export function scopesFor(tier: Tier, write: boolean): string[] {
  return [READ_SCOPE, ...(tier === 'open' ? [] : [TIER_SCOPES.personal]), ...(tier === 'private' ? [TIER_SCOPES.private] : []),
    ...(write ? [WRITE_SCOPE] : []), 'offline_access'];
}

export function tierFor(scopes: readonly string[]): Tier {
  if (scopes.includes(TIER_SCOPES.private)) return 'private';
  return scopes.includes(TIER_SCOPES.personal) ? 'personal' : 'open';
}

export const OPTIONAL_TOOLS = ['capture_conversation', 'log_meal', 'log_decision'] as const;
export type OptionalTool = typeof OPTIONAL_TOOLS[number];
export type Locale = 'en' | 'zh';
export interface RepositoryOptions {
  enabledTools?: readonly OptionalTool[];
  committer?: { name: string; email: string };
  /** The highest tier this caller may see. Defaults to the lowest. */
  tier?: Tier;
}

/** Supplies tokens that expire. `reset` drops one that GitHub rejected. */
export interface TokenSource { get(): Promise<string>; reset(token: string): void }

export const isPrivateKey = (value: unknown): value is string =>
  typeof value === 'string' && /^\s*-----BEGIN (RSA )?PRIVATE KEY-----[\sA-Za-z0-9+/=]+-----END (RSA )?PRIVATE KEY-----\s*$/.test(value);

export class ConfigurationError extends Error {
  constructor(field: string, requirement: string) {
    super(`Invalid configuration: ${field} ${requirement}.`);
  }
}

function required(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ConfigurationError(field, 'is required');
  if (value !== value.trim() || [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new ConfigurationError(field, 'must not contain surrounding whitespace or control characters');
  return value;
}

function githubLogin(value: unknown, field: string): string {
  const login = required(value, field);
  if (!/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i.test(login) || login.includes('--'))
    throw new ConfigurationError(field, 'must be a valid GitHub login');
  return login;
}

function githubId(value: unknown): string {
  const id = required(value, 'ALLOWED_GITHUB_ID');
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
    throw new ConfigurationError('ALLOWED_GITHUB_ID', 'must be a positive safe integer');
  return id;
}

export function validateTimeZone(value: string): string {
  try {
    if (!value || value !== value.trim() || /^[+-]/.test(value)) throw new Error();
    new Intl.DateTimeFormat('en', { timeZone: value }).format();
  } catch { throw new ConfigurationError('TIMEZONE', 'must be an IANA time zone'); }
  return value;
}

export function validateLocale(value: string): Locale {
  if (value !== 'en' && value !== 'zh') throw new ConfigurationError('LOCALE', 'must be en or zh');
  return value;
}

export function validateRepositoryConfiguration(token: string | TokenSource, owner: string, repo: string, options: RepositoryOptions = {}): void {
  if (typeof token === 'string') required(token, 'OWNCONTEXT_GITHUB_TOKEN');
  githubLogin(owner, 'GITHUB_OWNER');
  required(repo, 'GITHUB_REPO');
  if (!/^[a-z\d_.-]{1,100}$/i.test(repo) || /^\.+$/.test(repo))
    throw new ConfigurationError('GITHUB_REPO', 'must be a repository name, not a URL or path');
  if (options.enabledTools?.some(tool => !OPTIONAL_TOOLS.includes(tool)))
    throw new ConfigurationError('ENABLED_TOOLS', `must contain only ${OPTIONAL_TOOLS.join(', ')}`);
  if (options.committer) {
    required(options.committer.name, 'COMMITTER_NAME');
    const email = required(options.committer.email, 'COMMITTER_EMAIL');
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email))
      throw new ConfigurationError('COMMITTER_EMAIL', 'must be an email address');
  }
}

export function loadConfig(env: Env) {
  const login = githubLogin(env.ALLOWED_GITHUB_LOGIN, 'ALLOWED_GITHUB_LOGIN');
  const id = githubId(env.ALLOWED_GITHUB_ID);
  required(env.GITHUB_CLIENT_ID, 'GITHUB_CLIENT_ID');
  required(env.GITHUB_CLIENT_SECRET, 'GITHUB_CLIENT_SECRET');
  if (!env.OAUTH_KV || ['get', 'put', 'delete', 'list'].some(method => typeof (env.OAUTH_KV as unknown as Record<string, unknown>)[method] !== 'function'))
    throw new ConfigurationError('OAUTH_KV', 'must be bound to a KV namespace');
  const tools = env.ENABLED_TOOLS === undefined || env.ENABLED_TOOLS.trim() === ''
    ? [] : env.ENABLED_TOOLS.split(',').map(tool => tool.trim());
  if (tools.some(tool => !OPTIONAL_TOOLS.includes(tool as OptionalTool)))
    throw new ConfigurationError('ENABLED_TOOLS', `must contain only ${OPTIONAL_TOOLS.join(', ')}`);
  const committer = env.COMMITTER_NAME !== undefined || env.COMMITTER_EMAIL !== undefined
    ? { name: required(env.COMMITTER_NAME, 'COMMITTER_NAME'), email: required(env.COMMITTER_EMAIL, 'COMMITTER_EMAIL') } : undefined;
  const repository: RepositoryOptions = { enabledTools: [...new Set(tools)] as OptionalTool[], committer };
  if (env.GITHUB_APP_PRIVATE_KEY !== undefined) {
    if (!isPrivateKey(env.GITHUB_APP_PRIVATE_KEY)) throw new ConfigurationError('GITHUB_APP_PRIVATE_KEY', 'must be the whole .pem file from GitHub');
    if (env.OWNCONTEXT_GITHUB_TOKEN !== undefined) throw new ConfigurationError('OWNCONTEXT_GITHUB_TOKEN', 'must be removed when GITHUB_APP_PRIVATE_KEY is set');
  }
  validateRepositoryConfiguration(env.GITHUB_APP_PRIVATE_KEY === undefined ? env.OWNCONTEXT_GITHUB_TOKEN ?? '' : 'app', env.GITHUB_OWNER, env.GITHUB_REPO, repository);
  return { login, id, repository, timeZone: validateTimeZone(env.TIMEZONE ?? 'UTC'), locale: validateLocale(env.LOCALE ?? 'en') };
}

export function isAllowedIdentity(value: unknown, env: Env): value is AuthProps {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const login = githubLogin(env.ALLOWED_GITHUB_LOGIN, 'ALLOWED_GITHUB_LOGIN');
    const id = githubId(env.ALLOWED_GITHUB_ID);
    const identity = value as Partial<AuthProps>;
    return typeof identity.githubLogin === 'string' && identity.githubLogin.toLowerCase() === login.toLowerCase()
      && identity.githubId === id;
  } catch { return false; }
}
