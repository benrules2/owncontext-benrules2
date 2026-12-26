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

## Limits

- Tiers and the log cover this server only. Anyone with direct access to the GitHub repository bypasses both.
- Once an AI has read a note, disconnecting it does not take that text back.
- An AI allowed to write can copy what it knows into a lower tier. Grant write access sparingly.
- `sealed` means "not served". The file is not encrypted.
- An AI can tell that something in the notes changed, because the version number covers the whole repository.
- Each tool call writes one log entry to Workers KV. Check that against your Cloudflare plan's daily write limit:
  once it runs out, reads stop.
- The Chinese documentation does not cover these changes yet.
