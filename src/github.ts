import { levelFor, parsePolicy, permits, POLICY_PATH, type AccessPolicy, type Level } from './access';
import { validateRepositoryConfiguration, type OptionalTool, type RepositoryOptions, type Tier, type TokenSource } from './env';
import { MODULE_WRITE_PATHS, NOTE_ROOTS, PROTECTED_PATHS, READ_ONLY_FILES, READ_ROOTS } from './layout';

export const MAX_FILE_BYTES = 200 * 1024;
const TEXT_EXTENSION = /\.(md|txt|json|jsonl|csv|yaml|yml)$/i;

export class KnowledgeError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

export function validatePath(path: string, mode: 'read' | 'note' | 'write' = 'read', enabledTools: readonly OptionalTool[] = []): string {
  if (!path || path.length > 240 || path.includes('..') || /[\\%]/.test(path)
    || [...path].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    || path.startsWith('/') || path.split('/').some(part => !part || part.startsWith('.'))) {
    throw new KnowledgeError(400, 'invalid_path');
  }
  const root = path.split('/')[0];
  if (!READ_ONLY_FILES.has(path) && (!READ_ROOTS.has(root) || !path.includes('/')))
    throw new KnowledgeError(403, 'path_not_allowed');
  if (!TEXT_EXTENSION.test(path)) throw new KnowledgeError(415, 'text_files_only');
  if (mode !== 'read' && (READ_ONLY_FILES.has(path) || PROTECTED_PATHS.has(path.toLowerCase())
    || /(?:^|\/)(?:agents|claude)\.md$/i.test(path))) {
    throw new KnowledgeError(403, 'protected_file');
  }
  if (mode === 'note' && (!NOTE_ROOTS.has(root) || !path.endsWith('.md')))
    throw new KnowledgeError(403, 'note_path_not_allowed');
  if (mode === 'write' && !NOTE_ROOTS.has(root)
    && !enabledTools.some(tool => MODULE_WRITE_PATHS[tool].test(path))) {
    throw new KnowledgeError(403, 'write_path_not_allowed');
  }
  return path;
}

export function bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function encode(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export interface FileEntry { path: string; sha: string; size: number; mode: string; type: string }
export interface FileData { path: string; sha: string; text: string }
export interface Tree { sha: string; tree: FileEntry[]; truncated: boolean }
export interface WriteResult { path: string; sha: string; commit: string | null; unchanged: boolean }
type Fetch = typeof fetch;

export class GitHubRepository {
  private branch?: string;
  private snapshot?: Tree;
  /** Everything servable before the tier filter. Only the owner page and `isWithheld` may use it. */
  private everything: { policy: AccessPolicy; paths: string[] } = { policy: parsePolicy(null), paths: [] };
  private content = new Map<string, string>();
  readonly base: string;

  readonly enabledTools: readonly OptionalTool[];
  private committer?: RepositoryOptions['committer'];
  private tier: Tier;

  constructor(private credential: string | TokenSource, owner: string, repo: string, private request: Fetch = (input, init) => fetch(input, init), options: RepositoryOptions = {}) {
    validateRepositoryConfiguration(credential, owner, repo, options);
    this.enabledTools = Object.freeze([...(options.enabledTools ?? [])]);
    this.committer = options.committer ? { ...options.committer } : undefined;
    this.tier = options.tier ?? 'open';
    this.base = `https://api.github.com/repos/${owner}/${repo}`;
  }

  private async api<T>(suffix: string, init: RequestInit = {}): Promise<T> {
    const token = typeof this.credential === 'string' ? this.credential : await this.credential.get();
    let response = await this.send(token, suffix, init);
    // An app's token stops working early when the owner uninstalls the app or changes its repositories. Try once with a new one.
    if (typeof this.credential !== 'string' && (response.status === 401 || (response.status === 404 && !suffix))) {
      this.credential.reset(token);
      response = await this.send(await this.credential.get(), suffix, init);
    }
    if (!response.ok) throw new KnowledgeError(response.status, 'github_request_failed');
    return response.json() as Promise<T>;
  }

  private async send(token: string, suffix: string, init: RequestInit): Promise<Response> {
    try {
      return await this.request(this.base + suffix, {
        ...init, redirect: 'manual', signal: AbortSignal.timeout(15_000),
        headers: {
          'Authorization': `Bearer ${token}`, 'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'owncontext',
          'Content-Type': 'application/json',
        },
      });
    } catch { throw new KnowledgeError(502, 'github_unavailable'); }
  }

  private async privateBranch(): Promise<string> {
    if (this.branch) return this.branch;
    const repo = await this.api<{ private: boolean; default_branch: string }>('');
    if (!repo.private) throw new KnowledgeError(403, 'repository_must_be_private');
    this.branch = repo.default_branch;
    return this.branch;
  }

  async tree(refresh = false): Promise<Tree> {
    if (!refresh && this.snapshot) return this.snapshot;
    const branch = await this.privateBranch();
    const tree = await this.api<Tree>(`/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    if (tree.truncated) throw new KnowledgeError(413, 'repository_tree_truncated');
    const policy = await this.policy(tree);
    const servable = tree.tree.filter(entry => {
      if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)
        || entry.size > MAX_FILE_BYTES) return false;
      try { validatePath(entry.path); return true; } catch { return false; }
    }).sort((a, b) => a.path.localeCompare(b.path));
    this.everything = { policy, paths: servable.map(entry => entry.path) };
    this.snapshot = { ...tree, tree: servable.filter(entry => permits(this.tier, levelFor(policy, entry.path))) };
    return this.snapshot;
  }

  private async policy(tree: Tree): Promise<AccessPolicy> {
    const entry = tree.tree.find(file => file.path === POLICY_PATH);
    if (!entry) return parsePolicy(null);
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || entry.size > MAX_FILE_BYTES)
      throw new KnowledgeError(503, 'access_policy_invalid');
    return parsePolicy(await this.blob(entry.sha));
  }

  /** True when a note exists but this caller's tier hides it. Never tell the client. */
  async isWithheld(path: string): Promise<boolean> {
    const visible = await this.tree();
    return this.everything.paths.includes(path) && !visible.tree.some(entry => entry.path === path);
  }

  /** Every servable path with its level, for the owner only. */
  async classified(): Promise<{ policy: AccessPolicy; files: { path: string; level: Level }[] }> {
    await this.tree();
    const { policy, paths } = this.everything;
    return { policy, files: paths.map(path => ({ path, level: levelFor(policy, path) })) };
  }

  private async blob(sha: string): Promise<string> {
    const cached = this.content.get(sha);
    if (cached !== undefined) return cached;
    const blob = await this.api<{ size: number; encoding: string; content: string }>(`/git/blobs/${sha}`);
    if (blob.size > MAX_FILE_BYTES || blob.encoding !== 'base64')
      throw new KnowledgeError(413, 'file_too_large_or_not_text');
    let text: string;
    try {
      const raw = atob(blob.content.replace(/\s/g, ''));
      if (raw.length > MAX_FILE_BYTES) throw new Error('size');
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(raw, char => char.charCodeAt(0)));
    } catch { throw new KnowledgeError(415, 'invalid_utf8'); }
    if (text.includes('\0')) throw new KnowledgeError(415, 'binary_content');
    if (this.content.size >= 40) this.content.delete(this.content.keys().next().value!);
    this.content.set(sha, text);
    return text;
  }

  async read(path: string, refresh = false): Promise<FileData | null> {
    validatePath(path);
    const tree = await this.tree(refresh);
    const entry = tree.tree.find(file => file.path === path);
    if (!entry) return null;
    return { path, sha: entry.sha, text: await this.blob(entry.sha) };
  }

  async put(path: string, text: string, sha: string | undefined, message: string): Promise<WriteResult> {
    validatePath(path, 'write', this.enabledTools);
    if (bytes(text) > MAX_FILE_BYTES) throw new KnowledgeError(413, 'file_too_large');
    if (text.includes('\0')) throw new KnowledgeError(415, 'binary_content');
    await this.tree();
    if (!permits(this.tier, levelFor(this.everything.policy, path))) throw new KnowledgeError(403, 'path_not_granted');
    const branch = await this.privateBranch();
    const result = await this.api<{ content: { sha: string }; commit: { sha: string } }>(
      `/contents/${path.split('/').map(encodeURIComponent).join('/')}`,
      { method: 'PUT', body: JSON.stringify({ message, content: encode(text), sha, branch,
        committer: this.committer }) },
    );
    this.snapshot = undefined;
    return { path, sha: result.content.sha, commit: result.commit.sha, unchanged: false };
  }

  async mutate(path: string, message: string, transform: (current: string | null) => string): Promise<WriteResult> {
    validatePath(path, 'write', this.enabledTools);
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await this.read(path, true);
      const next = transform(current?.text ?? null);
      if (current?.text === next) return { path, sha: current.sha, commit: null, unchanged: true };
      try { return await this.put(path, next, current?.sha, message); }
      catch (error) {
        if (!(error instanceof KnowledgeError) || ![409, 422].includes(error.status) || attempt === 3) throw error;
      }
    }
    throw new KnowledgeError(409, 'write_conflict');
  }
}
