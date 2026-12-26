import { parse } from 'yaml';
import { TIERS, type Tier } from './env';
import { KnowledgeError } from './github';

/** Lives at the root of the notes repository. No MCP tool can read or change it. */
export const POLICY_PATH = 'access.yaml';
/** `sealed` is never served to any client, whatever it was granted. */
export const LEVELS = [...TIERS, 'sealed'] as const;
export type Level = typeof LEVELS[number];
export interface AccessPolicy { default: Level; rules: ReadonlyMap<string, Level> }

const invalid = () => new KnowledgeError(503, 'access_policy_invalid');
const isLevel = (value: unknown): value is Level => LEVELS.includes(value as Level);

/** Globs and slashless folders are refused: a rule that silently matched nothing would leave notes exposed. */
function isRule(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim() && !/^\/|\.\.|\/\/|[\\%*?[\]{}]/.test(value)
    && (value.endsWith('/') || /\.[a-z]+$/i.test(value));
}

/** Without a policy every note needs the highest grant. A policy with any mistake is refused whole. */
export function parsePolicy(text: string | null): AccessPolicy {
  if (text === null) return { default: 'private', rules: new Map() };
  let value: unknown;
  try { value = parse(text, { maxAliasCount: 0, uniqueKeys: true }); } catch { throw invalid(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const { version, default: fallback = 'private', tiers = {}, ...unknown } = value as Record<string, unknown>;
  if (version !== 1 || Object.keys(unknown).length || !isLevel(fallback)) throw invalid();
  const rules = new Map<string, Level>();
  if (tiers !== null) {
    if (typeof tiers !== 'object' || Array.isArray(tiers)) throw invalid();
    for (const [level, paths] of Object.entries(tiers as Record<string, unknown>)) {
      if (!isLevel(level)) throw invalid();
      if (paths === null) continue;
      if (!Array.isArray(paths)) throw invalid();
      for (const path of paths) {
        if (!isRule(path) || rules.has(path)) throw invalid();
        rules.set(path, level);
      }
    }
  }
  return { default: fallback, rules };
}

/** An exact file rule wins, then the deepest folder rule, then the default. */
export function levelFor(policy: AccessPolicy, path: string): Level {
  const exact = policy.rules.get(path);
  if (exact) return exact;
  for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
    const level = policy.rules.get(path.slice(0, end + 1));
    if (level) return level;
  }
  return policy.default;
}

export function permits(granted: Tier, level: Level): boolean {
  return level !== 'sealed' && TIERS.indexOf(level) <= TIERS.indexOf(granted);
}

/** Rules that match no file are usually typos, so the owner page points them out. */
export function unmatchedRules(policy: AccessPolicy, paths: readonly string[]): string[] {
  return [...policy.rules.keys()].filter(rule => !paths.some(path => rule.endsWith('/') ? path.startsWith(rule) : path === rule));
}
