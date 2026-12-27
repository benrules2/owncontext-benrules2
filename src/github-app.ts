import { isPrivateKey, type Env, type TokenSource } from './env';
import { KnowledgeError } from './github';

const API = 'https://api.github.com';
/** Installation tokens last an hour. Stop using one a little early, so it cannot expire mid-request. */
const EARLY_MS = 5 * 60_000;

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function der(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const body = parts.flatMap(part => [...part]);
  const size: number[] = [];
  for (let rest = body.length; rest > 0; rest = Math.floor(rest / 256)) size.unshift(rest % 256);
  return Uint8Array.from([tag, ...(body.length < 128 ? [body.length] : [0x80 | size.length, ...size]), ...body]);
}

/** GitHub issues PKCS#1 keys ("RSA PRIVATE KEY"), but Web Crypto only imports PKCS#8, which wraps one. */
function pkcs8(pem: string): Uint8Array<ArrayBuffer> {
  const key = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, '')), char => char.charCodeAt(0));
  if (!/^-----BEGIN RSA /.test(pem.trim())) return key;
  const rsaEncryption = Uint8Array.from([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  return Uint8Array.from(der(0x30, Uint8Array.from([0x02, 0x01, 0x00]), rsaEncryption, der(0x04, key)));
}

async function appJwt(clientId: string, privateKey: string): Promise<string> {
  const part = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
  const now = Math.floor(Date.now() / 1000);
  // Backdated a minute for clock drift, as GitHub advises. GitHub's maximum lifetime is ten minutes.
  const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: now - 60, exp: now + 300, iss: clientId })}`;
  let signature: ArrayBuffer;
  try {
    const key = await crypto.subtle.importKey('pkcs8', pkcs8(privateKey), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  } catch { throw new KnowledgeError(503, 'github_app_key_invalid'); }
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

/** Repository access through an installed GitHub App: short-lived tokens for one repository, kept in memory only. */
export class GitHubApp implements TokenSource {
  private current?: { token: Promise<string>; expires: number; value?: string };

  constructor(private clientId: string, private privateKey: string, private owner: string, private repo: string) {}

  private async call(path: string, body?: unknown): Promise<Record<string, unknown>> {
    const jwt = await appJwt(this.clientId, this.privateKey);
    let response: Response;
    try {
      response = await fetch(API + path, {
        method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, redirect: 'manual', signal: AbortSignal.timeout(15_000),
        headers: { 'Authorization': `Bearer ${jwt}`, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10',
          'User-Agent': 'owncontext', 'Content-Type': 'application/json' },
      });
    } catch { throw new KnowledgeError(502, 'github_unavailable'); }
    if (response.status === 401) throw new KnowledgeError(503, 'github_app_key_rejected');
    if (response.status === 404)
      // GitHub also answers 404 when it does not know the client ID, which `/app` tells apart.
      throw new KnowledgeError(503, path === '/app' ? 'github_app_unknown' : 'github_app_not_installed');
    if (response.status === 422) throw new KnowledgeError(503, 'github_app_permission_missing');
    if (!response.ok) throw new KnowledgeError(502, 'github_app_request_failed');
    return response.json() as Promise<Record<string, unknown>>;
  }

  private async mint(): Promise<{ token: string; expires: number }> {
    const installation = await this.call(`/repos/${this.owner}/${this.repo}/installation`);
    // Ask for this repository alone, even if the owner installed the app on all of theirs.
    const access = await this.call(`/app/installations/${Number(installation.id)}/access_tokens`,
      { repositories: [this.repo], permissions: { contents: 'write', metadata: 'read' } });
    const expires = Date.parse(String(access.expires_at));
    if (typeof access.token !== 'string' || !access.token || Number.isNaN(expires)) throw new KnowledgeError(502, 'github_app_request_failed');
    return { token: access.token, expires };
  }

  get(): Promise<string> {
    if (this.current && this.current.expires - EARLY_MS > Date.now()) return this.current.token;
    // Requests that arrive together share one token, and a failure is not remembered.
    const next: NonNullable<GitHubApp['current']> = { expires: Infinity, token: this.mint().then(({ token, expires }) => { next.expires = expires; return next.value = token; },
      error => { if (this.current === next) this.current = undefined; throw error; }) };
    this.current = next;
    return next.token;
  }

  reset(token: string): void {
    // Another request may already have replaced the rejected token.
    if (this.current?.value === token) this.current = undefined;
  }

  /** Where the owner installs the app. GitHub lets them pick the repository there. */
  async installUrl(): Promise<string> {
    const { html_url: url } = await this.call('/app');
    if (typeof url !== 'string' || !url.startsWith('https://github.com/')) throw new KnowledgeError(502, 'github_app_request_failed');
    return `${url}/installations/new`;
  }
}

const apps = new Map<string, GitHubApp>();

/** The app for this configuration, or null when it uses a personal access token. One instance, so requests share its token. */
export function gitHubApp(env: Env): GitHubApp | null {
  const { GITHUB_APP_PRIVATE_KEY: key, GITHUB_CLIENT_ID: clientId, GITHUB_OWNER: owner, GITHUB_REPO: repo } = env;
  if (!isPrivateKey(key)) return null;
  const id = JSON.stringify([clientId, owner, repo, key]);
  let app = apps.get(id);
  if (!app) apps.set(id, app = new GitHubApp(clientId, key, owner, repo));
  return app;
}

export const repositoryCredential = (env: Env): string | TokenSource => gitHubApp(env) ?? env.OWNCONTEXT_GITHUB_TOKEN ?? '';
