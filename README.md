# obsidian-github-mcp

An MCP server for an Obsidian vault that lives in a GitHub repository, the setup you get with the
[Obsidian Git](https://github.com/Vinzent03/obsidian-git) plugin. It reads and writes the vault
through the GitHub API, so it works when Obsidian is closed and your computer is off, from Claude
on any device.

Most Obsidian MCP servers talk to the Local REST API plugin, so they only work while Obsidian is
running on that machine. This one treats the repository as the source of truth instead, and writes
small commits that Obsidian Git pulls like any other change.

- **Obsidian-aware:** `[[wiki links]]` resolved the way Obsidian resolves them, backlinks,
  frontmatter properties, `#tags` (nested ones too), daily notes from your Daily Notes settings, and
  Kanban boards made with the [Kanban plugin](https://github.com/mgmeyers/obsidian-kanban).
- **Safe with Obsidian Git:** every write is one small commit, fast-forwarded onto the branch, never
  force-pushed. If a note changed since the model read it, the write is refused instead of
  overwriting your edit (see [Working alongside Obsidian Git](#working-alongside-obsidian-git)).
- **Two ways to run:** a Cloudflare Worker (remote MCP over Streamable HTTP, works as a Claude
  custom connector) or a local stdio server for Claude Desktop, Claude Code, Cursor and others.

## Tools

Reading:

| Tool | What it does |
| --- | --- |
| `check_setup` | Checks GitHub access, that the repository is private, where the vault is, and whether Obsidian Git commits, pushes and pulls on its own. Each problem comes with the setting that fixes it. |
| `vault_info` | Repository, current commit, note count, folders, enabled plugins, daily-note settings, Kanban boards. |
| `list_notes` | Note paths, for the vault or one folder, optionally with attachments. |
| `read_note` | Text, frontmatter, tags, headings and the note's `sha` (by path or by name, like a `[[link]]`). |
| `search_notes` | Full-text search (all words must match, "quoted phrases"), filters by folder, tag or property. |
| `list_tags` | Every tag with how many notes use it. |
| `get_links` | Outgoing links (resolved or not) and backlinks with the line they're on. |
| `read_kanban` | Lanes and cards of a Kanban board, in order. |
| `get_daily_note` | The daily note for a date, using your Daily Notes folder and file-name format. |
| `recent_changes` | Latest commits from any device, optionally for one note. |

Writing (each one is a single commit):

| Tool | What it does |
| --- | --- |
| `create_note` | New note; refuses if the path exists. |
| `append_to_note` | Append at the end or under a heading; can create the note (handy for daily notes). |
| `edit_note` | Replace an exact piece of text (must be unique unless `replace_all`). |
| `write_note` | Replace a whole note; needs the `sha` from `read_note`. |
| `update_frontmatter` | Set or remove properties, add or remove tags, keeping the rest of the YAML as written. |
| `move_note` | Move or rename, and update `[[links]]` and Markdown links to it in other notes, in one commit. |
| `kanban_add_card` | Add a card to a lane (bottom, top or a position). |
| `kanban_move_card` | Move a card between lanes or reorder it. Lanes marked Complete check the card, as the plugin does. |
| `kanban_update_card` | Edit a card's text, check or uncheck it, archive it or delete it. |

Writes only touch `.md` files and never hidden folders such as `.obsidian` or `.git`. Set
`READ_ONLY=true` to turn all writing off.

## New to Obsidian Git? Start here

If your vault isn't on GitHub yet, this takes about 15 minutes. You need a GitHub account and
Obsidian on a computer (git must be installed there: check with `git --version`).

1. **Make a private repository on GitHub** for the vault: [github.com/new](https://github.com/new),
   visibility **Private**, and no README, .gitignore or license, so it starts empty.
2. **Install Obsidian Git** in Obsidian: Settings > Community plugins > Browse, search for
   **Git** (by Vinzent), then Install and Enable.
3. **Keep device-specific files out of git.** Create a file named `.gitignore` in the vault folder:

   ```gitignore
   .obsidian/workspace.json
   .obsidian/workspace-mobile.json
   .trash/
   ```

4. **Connect the vault to the repository** from a terminal in the vault folder (replace the URL with
   your repository's):

   ```sh
   git init -b main
   git add -A
   git commit -m "First commit of my vault"
   git remote add origin https://github.com/your-name/your-vault.git
   git push -u origin main
   ```

   GitHub asks you to sign in the first time. Obsidian Git can also do this from Obsidian's command
   palette ("Initialize a new repo", "Edit remotes", then "Commit-and-sync").
5. **Turn on automatic sync** in Obsidian Git's settings:
   - **Auto commit-and-sync interval (minutes):** 5 to 10
   - **Auto pull interval (minutes):** 5
   - **Pull on startup:** on
   - **Pull before push:** on

   Your notes now reach GitHub every few minutes, and edits made by Claude reach Obsidian the
   same way.
6. **On your phone (optional):** Obsidian Git also runs on mobile, using "Clone an existing remote
   repo" and a GitHub token. Its mobile support is more limited and can be slow on large vaults, so
   many people sync the phone another way and let the desktop handle git.
7. **Set up this server** as described in [Setup](#setup), then ask Claude to run **check_setup**.
   It confirms everything above, and for anything missing it names the exact setting to change.

## Working alongside Obsidian Git

Obsidian Git commits and pulls on a timer on each device. A conflict happens when the same lines
of the same file change on both sides between two syncs. This server keeps that unlikely:

1. **It always works on the newest commit.** Before writing, it reads the branch head and the
   current version of the note, applies the change to that, and commits on top of it.
2. **It never force-pushes.** The branch moves only by fast-forward. If another device pushed in
   the meantime, the server re-reads and re-applies its change (up to three times) rather than
   replacing theirs.
3. **It refuses stale writes.** `write_note` requires the `sha` you got from `read_note`, and
   `edit_note`, `update_frontmatter` and the Kanban tools accept one too. If the note changed since,
   nothing is written and the model is told to read it again.
4. **It keeps commits small.** One logical change, usually one file, with a message such as
   `vault: kanban: move "Dune" to Done in Boards/Projects.md`.

On your devices, these Obsidian Git settings help:

- **Auto pull interval:** a few minutes, and **Pull on startup** on, so edits from Claude arrive
  before you start typing in the same note.
- **Pull before push** on, with **Sync method** set to rebase or merge.

A conflict is still possible if you edit a note in Obsidian and, before your next sync, Claude
edits the same lines of that note. Obsidian Git then shows the conflict as usual.

## Setup

### 1. A GitHub token

Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new):

- **Repository access:** only the vault repository.
- **Permissions:** Contents: Read and write (Read-only is enough with `READ_ONLY=true`).

### 2a. Run it on Cloudflare Workers (remote, for Claude on any device)

Needs Node 20+ and a Cloudflare account (the free plan is enough).

```sh
npm install
npx wrangler login
```

Set `GITHUB_REPO` (and optionally `GITHUB_BRANCH`, `VAULT_PATH`, `TIMEZONE`) under `vars` in
`wrangler.jsonc`, then deploy and set the two secrets (each command prompts for the value):

```sh
npx wrangler deploy
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put MCP_PATH_SECRET
```

`MCP_PATH_SECRET` is a long random string (24+ characters), for example from `openssl rand -hex 24`.
The endpoint is only reachable at `https://<your-worker>.workers.dev/mcp/<MCP_PATH_SECRET>`, or at
`/mcp` with `Authorization: Bearer <MCP_PATH_SECRET>`. Anything else gets a plain 404, and without
a strong secret the server refuses all MCP requests. Treat the full URL like a password: anyone
who has it can read and edit your vault.

In Claude, add a custom connector with that URL, then ask Claude to run `check_setup`.

### 2b. Run it locally over stdio

```sh
npm install
npm run build:node
```

Then add it to your MCP client, for example Claude Desktop's `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "obsidian-vault": {
      "command": "node",
      "args": ["/path/to/obsidian-github-mcp/dist-node/stdio.js"],
      "env": {
        "GITHUB_TOKEN": "github_pat_...",
        "GITHUB_REPO": "your-name/your-vault",
        "TIMEZONE": "Europe/Berlin"
      }
    }
  }
}
```

### Settings

| Variable | Required | Meaning |
| --- | --- | --- |
| `GITHUB_TOKEN` | yes | Fine-grained token for the vault repository. Secret. |
| `GITHUB_REPO` | yes | `owner/repo`. |
| `MCP_PATH_SECRET` | Worker only | Guards the endpoint. Secret. |
| `GITHUB_BRANCH` | no | Branch to read and commit to. Default: the repository's default branch. |
| `VAULT_PATH` | no | Folder inside the repository that holds the vault. Default: the root. |
| `READ_ONLY` | no | `true` disables all write tools. |
| `COMMIT_PREFIX` | no | Start of every commit message. Default `vault: `. |
| `COMMIT_AUTHOR_NAME`, `COMMIT_AUTHOR_EMAIL` | no | Commit author. Default: the token's user. |
| `TIMEZONE` | no | IANA time zone for "today" in `get_daily_note`. Default `UTC`. |

## How it works

- Reads of a single note use the GitHub Contents API at the branch head.
- Search, tags, links and listings download the repository once as a tarball for the current
  commit and keep it in memory, keyed by commit, so the next call is fast and a new commit is
  picked up straight away. Attachments are listed but not kept in memory.
- Writes use the Git Data API: one new tree and commit on top of the head, then a fast-forward
  update of the branch.

Limits: search is plain word matching, not semantic. Notes over 1 MB are read through the blob
API. On the Workers free plan a request can make 50 GitHub calls, which is plenty for these tools.

## Development

```sh
npm test          # builds the Worker and runs the end-to-end tests against an in-memory GitHub
npm run typecheck
npm run dev       # local Worker with .dev.vars (copy .dev.vars.example)
```

The tests need no token and no network.

## Credits

Ideas, not code, came from these projects. Thanks to their authors:

- [obsidian-mcp-server](https://github.com/cyanheads/obsidian-mcp-server) (Apache-2.0):
  frontmatter and tag management, path checks and a read-only mode.
- [Vault Cortex](https://github.com/aliasunder/vault-cortex) (MIT): Kanban lane awareness, and
  rewriting links when a note moves.
- [obsidian-sync-mcp](https://github.com/es617/obsidian-sync-mcp) (MIT): note metadata with links
  and backlinks.
- [mcp-obsidian](https://github.com/MarkusPfundstein/mcp-obsidian) (MIT), and the GitHub-based
  [obsidian-github-mcp by Hint Services](https://github.com/hint-services/obsidian-github-mcp) (MIT)
  and [obsidian-github-mcp by SarutobiSasuke8](https://github.com/SarutobiSasuke8/obsidian-github-mcp)
  (Apache-2.0), which showed that a vault on GitHub is a good place to work from.

## License

MIT
