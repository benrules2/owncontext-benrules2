import { LEVELS, POLICY_PATH, permits, unmatchedRules, type AccessPolicy, type Level } from './access';
import { escapeHtml } from './auth';
import { TIERS, type Tier } from './env';
import { READ_LOG_DAYS, type ReadLogEntry } from './read-log';
import { zonedTime } from './time';

interface Connection { id: string; clientId: string; label: string; tier: Tier; write: boolean; connectedAt: Date }
interface NotesSummary { counts: Record<Level, number>; visible: Record<Tier, number>; unmatched: string[]; hasRules: boolean }
interface OwnerView {
  connections: Connection[];
  log: { entries: ReadLogEntry[]; cursor?: string };
  notes: NotesSummary | { error: string; installUrl?: string };
  timeZone: string;
}

const STYLE = `:root{color-scheme:light dark}
body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:1.5rem 1rem 4rem}
main{max-width:60rem;margin:auto}h1{font-size:1.5rem}h2{font-size:1.15rem;margin-top:2.5rem}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}
th,td{text-align:left;vertical-align:top;padding:.5rem .75rem .5rem 0;border-bottom:1px solid color-mix(in srgb,currentColor 20%,transparent)}
th{font-weight:600}td.time{white-space:nowrap}ul{margin:0;padding:0;list-style:none}code{overflow-wrap:anywhere}
button,.button{font:inherit;padding:.4rem .8rem;border:1px solid currentColor;border-radius:.4rem;background:none;color:inherit;cursor:pointer;text-decoration:none;display:inline-block}
.warn{border-left:4px solid #c2410c;padding:.25rem 0 .25rem .75rem}`;

const shell = (body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Who read what</title><style>${STYLE}</style></head>
<body><main>${body}</main></body></html>`;

const TOOL_NAMES: Record<string, string> = {
  get_context: 'Loaded your profile', search: 'Searched', read: 'Read a note', remember: 'Added a fact', update_note: 'Edited a note',
  capture_conversation: 'Saved a conversation', log_meal: 'Logged a meal', log_decision: 'Logged a decision',
};

export function classifiedSummary({ policy, files }: { policy: AccessPolicy; files: { path: string; level: Level }[] }): NotesSummary {
  return {
    counts: Object.fromEntries(LEVELS.map(level => [level, files.filter(file => file.level === level).length])) as Record<Level, number>,
    visible: Object.fromEntries(TIERS.map(tier => [tier, files.filter(file => permits(tier, file.level)).length])) as Record<Tier, number>,
    unmatched: unmatchedRules(policy, files.map(file => file.path)),
    hasRules: policy.rules.size > 0 || policy.default !== 'private',
  };
}

export function signInPage(): string {
  return shell('<h1>Who read what</h1><p>See which AI read which of your notes, and disconnect any of them. Only the owner can sign in.</p><p><a class="button" href="/owner/login">Sign in with GitHub</a></p>');
}

function outcome(entry: ReadLogEntry): string {
  if (entry.withheld) return 'Refused: above its tier';
  if (entry.status === 200) return 'OK';
  if (entry.status === 403) return 'Refused';
  if (entry.status === 404) return 'Not found';
  return `Failed (${entry.status})`;
}

function notesSection(notes: OwnerView['notes']): string {
  if ('error' in notes && notes.error === 'github_app_not_installed')
    return `<p class="warn">This server has no access to your notes repository yet, so no AI can read anything. Install its GitHub app, choose “Only select repositories” and pick your notes repository.</p>${
      notes.installUrl ? `<p><a class="button" href="${escapeHtml(notes.installUrl)}">Install on GitHub</a></p>` : ''}`;
  if ('error' in notes) return `<p class="warn">${notes.error === 'access_policy_invalid'
    ? `<code>${POLICY_PATH}</code> has a mistake in it, so no AI can read anything until you fix it.`
    : notes.error === 'github_app_unknown' ? 'GitHub does not recognise this server\'s app. Check its <code>GITHUB_CLIENT_ID</code>.'
    : `Your notes could not be loaded (${escapeHtml(notes.error)}).`}</p>`;
  const warnings = [
    ...(notes.hasRules ? [] : [`<p class="warn">You have no <code>${POLICY_PATH}</code> rules yet, so only an AI with the private tier can read anything.</p>`]),
    ...(notes.unmatched.length ? [`<p class="warn">These rules match no note, so check them for typos: ${notes.unmatched.map(rule => `<code>${escapeHtml(rule)}</code>`).join(', ')}</p>`] : []),
  ];
  return `${warnings.join('')}<div class="scroll"><table><thead><tr><th>Tier</th><th>Notes in it</th><th>Notes an AI with this tier can read</th></tr></thead><tbody>
${LEVELS.map(level => `<tr><td>${level}</td><td>${notes.counts[level]}</td><td>${level === 'sealed' ? 'none, ever' : notes.visible[level]}</td></tr>`).join('\n')}
</tbody></table></div>`;
}

export function ownerPage(view: OwnerView): string {
  const time = (date: Date) => zonedTime(date, view.timeZone).slice(0, 16).replace('T', ' ');
  const connections = view.connections.map(connection => `<tr><td>${escapeHtml(connection.label)}</td><td>${connection.tier}</td>
<td>${connection.write ? 'Yes' : 'No'}</td><td class="time">${time(connection.connectedAt)}</td>
<td><form method="post" action="/owner/disconnect"><input type="hidden" name="grant" value="${escapeHtml(connection.id)}"><button aria-label="Disconnect ${escapeHtml(connection.label)}">Disconnect</button></form></td></tr>`);
  const log = view.log.entries.map(entry => `<tr><td class="time">${time(new Date(entry.at))}</td><td>${escapeHtml(entry.label)}</td>
<td>${escapeHtml(TOOL_NAMES[entry.tool] ?? entry.tool)}${entry.query === undefined ? '' : ` for “${escapeHtml(entry.query)}”`}</td>
<td>${entry.files.length ? `<ul>${entry.files.map(file => `<li><code>${escapeHtml(file)}</code></li>`).join('')}</ul>` : 'None'}</td><td>${outcome(entry)}</td></tr>`);
  return shell(`<h1>Who read what</h1>
<h2>Connected AIs</h2>
${connections.length ? `<div class="scroll"><table><thead><tr><th>Name</th><th>Tier</th><th>Can write</th><th>Connected</th><th></th></tr></thead><tbody>
${connections.join('\n')}</tbody></table></div><p>To change an AI's tier, connect it again. A disconnected AI can take up to a minute to lose access.</p>` : '<p>None yet.</p>'}
<h2>Activity</h2>
${log.length ? `<div class="scroll"><table><thead><tr><th>When</th><th>AI</th><th>What it did</th><th>Notes</th><th>Result</th></tr></thead><tbody>
${log.join('\n')}</tbody></table></div>` : '<p>Nothing yet.</p>'}
${view.log.cursor ? `<p><a class="button" href="/owner?${escapeHtml(new URLSearchParams({ before: view.log.cursor }).toString())}">Older</a></p>` : ''}
<p>Times are in ${escapeHtml(view.timeZone)}. Entries are kept for ${READ_LOG_DAYS} days. Reading your notes directly on GitHub is not recorded here.</p>
<h2>Your notes by tier</h2>
${notesSection(view.notes)}`);
}
