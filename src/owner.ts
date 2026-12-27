import { classifiedSummary, ownerPage, signInPage } from './owner-page';
import { UpstreamError, authorizeUrl, githubIdentity, limitRequestBody, localError } from './auth';
import { ConfigurationError, isAllowedIdentity, loadConfig, tierFor, WRITE_SCOPE, type AuthProps, type Env } from './env';
import { GitHubRepository, KnowledgeError } from './github';
import { gitHubApp, repositoryCredential } from './github-app';
import { recent } from './read-log';

/** Must be registered in the GitHub app next to /callback: GitHub matches callback URLs exactly. */
const CALLBACK = '/callback/owner';
const LOGIN_COOKIE = '__Host-owncontext-login';
const SESSION_COOKIE = '__Host-owncontext-owner';
const LOGIN_SECONDS = 600;
const SESSION_SECONDS = 3600;

interface LoginState { use: 'login'; expires: number; state: string; verifier: string }
interface Session extends AuthProps { use: 'session'; expires: number }

export const isOwnerPath = (path: string) => path === '/owner' || path.startsWith('/owner/') || path === CALLBACK;

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));

function signingKey(env: Env): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(`owncontext owner page:${env.GITHUB_CLIENT_SECRET}`),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function seal(value: LoginState | Session, env: Env): Promise<string> {
  const payload = base64url(new TextEncoder().encode(JSON.stringify(value)));
  const signature = await crypto.subtle.sign('HMAC', await signingKey(env), new TextEncoder().encode(payload));
  return `${payload}.${base64url(new Uint8Array(signature))}`;
}

async function open<T extends LoginState | Session>(request: Request, name: string, use: T['use'], env: Env): Promise<T | null> {
  const cookie = request.headers.get('Cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`));
  const [payload, signature, extra] = cookie?.slice(name.length + 1).split('.') ?? [];
  if (!payload || !signature || extra !== undefined) return null;
  try {
    if (!await crypto.subtle.verify('HMAC', await signingKey(env), fromBase64url(signature), new TextEncoder().encode(payload))) return null;
    const value = JSON.parse(new TextDecoder().decode(fromBase64url(payload))) as T;
    return value.use === use && value.expires > Date.now() ? value : null;
  } catch { return null; }
}

// Lax, not Strict: the browser arrives back from github.com, and Strict cookies would be missing on that navigation.
const setCookie = (name: string, value: string, seconds: number) =>
  `${name}=${value}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=Lax`;

function page(html: string): Response {
  return new Response(html, { headers: {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    // same-origin, because no-referrer would make browsers send "Origin: null" with the disconnect form.
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  } });
}

async function startLogin(request: Request, env: Env): Promise<Response> {
  const login: LoginState = { use: 'login', expires: Date.now() + LOGIN_SECONDS * 1000,
    state: crypto.randomUUID(), verifier: crypto.randomUUID() + crypto.randomUUID() };
  const location = await authorizeUrl(env, new URL(CALLBACK, request.url).href, login.state, login.verifier);
  return new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store',
    'Set-Cookie': setCookie(LOGIN_COOKIE, await seal(login, env), LOGIN_SECONDS) } });
}

async function finishLogin(request: Request, env: Env): Promise<Response> {
  const login = await open<LoginState>(request, LOGIN_COOKIE, 'login', env);
  const query = new URL(request.url).searchParams;
  const code = query.get('code');
  if (!login || !code || query.get('state') !== login.state) return localError('Sign-in expired. Open /owner and try again.', 400);
  let identity: AuthProps;
  try {
    identity = await githubIdentity(code, { verifier: login.verifier, redirectUri: new URL(CALLBACK, request.url).href }, env);
  } catch (error) {
    return localError(error instanceof UpstreamError ? error.message : 'GitHub sign-in is temporarily unavailable.', 502);
  }
  if (!isAllowedIdentity(identity, env)) return localError('This GitHub account does not own this server.', 403);
  const session: Session = { ...identity, use: 'session', expires: Date.now() + SESSION_SECONDS * 1000 };
  const headers = new Headers({ Location: '/owner', 'Cache-Control': 'no-store' });
  headers.append('Set-Cookie', setCookie(SESSION_COOKIE, await seal(session, env), SESSION_SECONDS));
  headers.append('Set-Cookie', setCookie(LOGIN_COOKIE, '', 0));
  return new Response(null, { status: 302, headers });
}

async function connections(env: Env, userId: string) {
  const found = [];
  let cursor: string | undefined;
  do {
    const batch = await env.OAUTH_PROVIDER!.listUserGrants(userId, { cursor });
    found.push(...batch.items);
    cursor = batch.cursor;
  } while (cursor);
  return found.map(grant => ({
    id: grant.id, clientId: grant.clientId, connectedAt: new Date(grant.createdAt * 1000),
    label: typeof grant.metadata?.label === 'string' ? grant.metadata.label : 'Unnamed client',
    tier: tierFor(grant.scope), write: grant.scope.includes(WRITE_SCOPE),
  })).sort((a, b) => b.connectedAt.getTime() - a.connectedAt.getTime());
}

async function dashboard(request: Request, env: Env, session: Session): Promise<Response> {
  const config = loadConfig(env);
  const repository = new GitHubRepository(repositoryCredential(env), env.GITHUB_OWNER, env.GITHUB_REPO, undefined, config.repository);
  const [grants, log, notes] = await Promise.all([
    connections(env, session.githubId),
    recent(env.OAUTH_KV, 50, new URL(request.url).searchParams.get('before') ?? undefined),
    // The page must still work for disconnecting an AI when the notes or their policy cannot be loaded.
    repository.classified().then(classifiedSummary, async error => {
      const code = error instanceof KnowledgeError ? error.code : 'internal_error';
      const app = code === 'github_app_not_installed' ? gitHubApp(env) : null;
      if (!app) return { error: code };
      // Without an install address the app's own settings are wrong, so report that instead.
      return app.installUrl().then(installUrl => ({ error: code, installUrl }),
        failure => ({ error: failure instanceof KnowledgeError ? failure.code : 'internal_error' }));
    }),
  ]);
  return page(ownerPage({ connections: grants, log, notes, timeZone: config.timeZone }));
}

async function disconnect(request: Request, env: Env, session: Session): Promise<Response> {
  if (request.headers.get('Origin') !== new URL(request.url).origin) return localError('This form must be submitted from this server.', 403);
  const bounded = await limitRequestBody(request, 4096);
  if (bounded instanceof Response) return bounded;
  const grant = (await bounded.formData()).get('grant');
  if (typeof grant !== 'string' || !(await connections(env, session.githubId)).some(connection => connection.id === grant))
    return localError('That connection no longer exists.', 404);
  await env.OAUTH_PROVIDER!.revokeGrant(grant, session.githubId);
  return new Response(null, { status: 303, headers: { Location: '/owner', 'Cache-Control': 'no-store' } });
}

export async function handleOwner(request: Request, env: Env): Promise<Response> {
  const route = `${request.method} ${new URL(request.url).pathname}`;
  try {
    if (!env.OAUTH_PROVIDER) return localError('Authorization is not configured.', 503);
    if (route === 'GET /owner/login') return await startLogin(request, env);
    if (route === `GET ${CALLBACK}`) return await finishLogin(request, env);
    if (!['GET /owner', 'POST /owner/disconnect'].includes(route)) return localError('Not found.', 404);
    const session = await open<Session>(request, SESSION_COOKIE, 'session', env);
    if (!session || !isAllowedIdentity(session, env))
      return request.method === 'GET' ? page(signInPage()) : localError('Sign in again at /owner.', 401);
    return request.method === 'GET' ? await dashboard(request, env, session) : await disconnect(request, env, session);
  } catch (error) {
    return localError(error instanceof ConfigurationError ? error.message : 'The owner page is temporarily unavailable.', 503);
  }
}
