# What this copy adds to OwnContext

This is [OwnContext](https://github.com/clean99/owncontext) at commit `155bb5e` (Apache-2.0, copyright clean99),
modified to let the owner decide which AI sees which notes, and to show who read what.

## Try it on your own computer

Needs Node 24.11+. No GitHub or Cloudflare account, and nothing leaves the machine.

```sh
npm ci
npm run local                       # sample notes
npm run local -- --notes ~/my-notes # or your own folder, laid out like templates/knowledge
```

It prints the command that connects Claude Code and the address of the owner page. Your files are only
read: edits, connections and the log live in memory and are lost when it stops.

## Run it for real on your own machine

`npm run serve` runs the same server with real GitHub sign-in and your real notes repository, for a machine
that is already reachable through something like a Cloudflare Tunnel. No Workers deployment is needed.

1. Create a private notes repository and copy the contents of `templates/knowledge` into it.
2. Create a [GitHub OAuth App](https://github.com/settings/applications/new) with your public address as the
   homepage and two callback URLs: `https://YOUR-ADDRESS/callback` for connecting AIs, and
   `https://YOUR-ADDRESS/callback/owner` for the owner page. GitHub matches each one exactly.
3. Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for the notes repository
   only, with Contents: read and write.
4. `cp .env.example .env`, fill it in, then `chmod 600 .env`, `npm ci` and `npm run serve`.
5. Route your public address to `http://localhost:8788`, passing the original Host header (cloudflared does).

The server listens on `127.0.0.1` only. Connections and the read log are kept in `.owncontext/server/`, which
Git ignores. Do not put a login wall such as Cloudflare Access in front of the whole address: AI services
cannot get through it, and this server does its own sign-in.

### With an Install button instead of a token

A GitHub App replaces both the OAuth App and the token, so the notes' owner has no secret to copy or renew. That
suits a server you run for someone else. Use it in place of steps 2 and 3:

1. [Register a GitHub App](https://github.com/settings/apps/new). Add the same two callback URLs. Turn the webhook off,
   and leave "Request user authorization (OAuth) during installation" and the setup URL empty.
2. Give it one repository permission, Contents: read and write. (GitHub adds Metadata: read.)
3. Under "Where can this GitHub App be installed?", choose "Any account" if the notes belong to someone else.
   Strangers could then install it, which gives them nothing: each server serves one owner and one repository.
4. Put its client ID and a new client secret in `.env`. Generate a private key, move the `.pem` file somewhere
   private, `chmod 600` it, and set `GITHUB_APP_PRIVATE_KEY_FILE`. Leave `OWNCONTEXT_GITHUB_TOKEN` empty.
5. The owner opens `/owner`, signs in and presses **Install on GitHub**, choosing only the notes repository.

The server asks GitHub for tokens that last an hour, cover that one repository and are kept in memory. Uninstalling
the app cuts it off. Edits appear in Git history as the app, not the owner. One app can serve several people: run a
copy of the server for each and add their callback URLs (GitHub allows ten). Whoever holds the private key can reach
every repository the app is installed on, so guard it. `npm run setup` for Cloudflare Workers still uses a token.

## Trust tiers

`access.yaml` in the notes repository puts each note or folder in a tier. Start from
[the template](templates/knowledge/access.yaml).

| Tier | Which AIs can read it |
| --- | --- |
| `open` | any AI you connect |
| `personal` | those you grant personal or private |
| `private` | those you grant private |
| `sealed` | none, ever |

- You pick the tier when you approve a connection. The default is `open`.
- The most specific rule wins. Notes no rule covers use the file's `default`, or `private` if it has none.
- A mistake in the file blocks all reads until it is fixed. With no file, everything is `private`.
- An AI asking for a note above its tier gets the same "not found" as for a note that does not exist.
- No AI can read or change `access.yaml`.

## Who read what

`/owner` (sign in with the owner's GitHub account) lists the connected AIs, what each one read, searched for
or was refused, and a Disconnect button. If a read cannot be logged, the AI does not get the note.
Entries hold note paths and search words, not note text, and expire after 90 days.

This page needs its own callback URL, `/callback/owner`, in the GitHub OAuth App. That applies on Cloudflare Workers
too, where the quickstart lists only `/callback`.

## Limits

- Tiers and the log cover this server only. Anyone with direct access to the GitHub repository bypasses both.
- Once an AI has read a note, disconnecting it does not take that text back.
- An AI allowed to write can copy what it knows into a lower tier. Grant write access sparingly.
- `sealed` means "not served". The file is not encrypted.
- An AI can tell that something in the notes changed, because the version number covers the whole repository.
- On Cloudflare Workers, each tool call writes one log entry to Workers KV. Check that against your Cloudflare plan's daily write limit:
  once it runs out, reads stop.
- The Chinese documentation does not cover these changes yet.
