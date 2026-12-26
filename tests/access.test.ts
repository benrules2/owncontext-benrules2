import { describe, expect, it } from 'vitest';
import { levelFor, parsePolicy, permits, unmatchedRules } from '../src/access';
import { scopesFor, tierFor, TIERS } from '../src/env';
import { RepositoryFixture } from './support/repository';

const policy = (body: string) => parsePolicy(`version: 1\n${body}`);

describe('access policy', () => {
  it('treats everything as private when there is no policy', () => {
    expect(levelFor(parsePolicy(null), 'me/profile.md')).toBe('private');
  });

  it('prefers an exact file, then the deepest folder, then the default', () => {
    const rules = policy('default: open\ntiers:\n  personal: [me/]\n  private: [me/health/]\n  sealed: [me/health/a.md]\n');
    expect(['topics/x.md', 'me/x.md', 'me/health/x.md', 'me/health/a.md', 'me/health/sub/a.md', 'mexico/x.md'].map(path => levelFor(rules, path)))
      .toEqual(['open', 'personal', 'private', 'sealed', 'private', 'open']);
  });

  it('defaults to private when only some notes are listed', () => {
    expect(levelFor(policy('tiers:\n  open: [topics/]\n'), 'people/x.md')).toBe('private');
  });

  it.each([
    ['', 'empty'], ['default: open', 'no version'], ['version: 2', 'unknown version'], ['version: 1\ndefault: public', 'unknown default'],
    ['version: 1\ntier:\n  sealed: [me/]', 'misspelled key'], ['version: 1\ntiers:\n  secret: [me/]', 'unknown tier'],
    ['version: 1\ntiers:\n  sealed: me/', 'not a list'], ['version: 1\ntiers:\n  sealed: [people]', 'folder without slash'],
    ['version: 1\ntiers:\n  sealed: [people/*]', 'glob'], ['version: 1\ntiers:\n  sealed: [/people/]', 'leading slash'],
    ['version: 1\ntiers:\n  open: [me/]\n  sealed: [me/]', 'same path twice'], ['version: 1\ntiers: [me/]', 'tiers not a map'], [': [', 'not YAML'],
  ])('refuses a policy with a mistake: %j (%s)', text => {
    expect(() => parsePolicy(text)).toThrow('access_policy_invalid');
  });

  it('never permits sealed notes and includes lower tiers in higher ones', () => {
    expect(TIERS.map(tier => (['open', 'personal', 'private', 'sealed'] as const).filter(level => permits(tier, level))))
      .toEqual([['open'], ['open', 'personal'], ['open', 'personal', 'private']]);
  });

  it('round-trips tiers through OAuth scopes and falls back to the lowest', () => {
    for (const tier of TIERS) expect(tierFor(scopesFor(tier, true))).toBe(tier);
    expect(tierFor([])).toBe('open');
  });

  it('reports rules that match no note', () => {
    expect(unmatchedRules(policy('tiers:\n  sealed: [poeple/, people/, me/a.md]\n'), ['people/x.md', 'me/b.md'])).toEqual(['poeple/', 'me/a.md']);
  });

  it('blocks every read while the policy is broken', async () => {
    const fixture = new RepositoryFixture();
    fixture.seedContext();
    fixture.set('access.yaml', 'version: 1\ntiers:\n  sealed: [people/*]\n');
    await expect(fixture.service().read('me/profile.md')).rejects.toMatchObject({ code: 'access_policy_invalid' });
    fixture.set('access.yaml', 'version: 1\ndefault: open\n', '120000');
    await expect(fixture.service().read('me/profile.md')).rejects.toMatchObject({ code: 'access_policy_invalid' });
  });
});
