import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GitHubError } from "./github.js";
import { Vault, basename, checkWritablePath, isNotePath, type Snapshot } from "./vault.js";
import {
  UserError,
  appendToEnd,
  appendUnderHeading,
  extractLinks,
  formatMomentDate,
  headings,
  noteTags,
  parseFrontmatter,
  updateFrontmatter,
} from "./markdown.js";
import { addCard, archiveCard, boardSummary, editCard, moveCard, parseBoard } from "./kanban.js";
import { search, tagCounts } from "./search.js";
import { checkSetup } from "./setup.js";

export const VERSION = "0.1.0";

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown) {
  const message =
    err instanceof UserError || err instanceof GitHubError
      ? err.message
      : `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

const guard =
  <A,>(fn: (args: A) => Promise<unknown>) =>
  async (args: A) => {
    try {
      return ok(await fn(args));
    } catch (e) {
      return fail(e);
    }
  };

const short = (s: string, n = 60) => {
  const one = s.split("\n")[0]!.trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
};

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

const noteArg = z
  .string()
  .min(1)
  .describe("Note path from the vault root (e.g. 'Projects/Plan.md') or just its name as in a [[link]] (e.g. 'Plan')");
const shaArg = z
  .string()
  .regex(/^[0-9a-f]{40}$/)
  .describe("The note's `sha` from your last read. If the note changed since, nothing is written.");

export interface ServerOptions {
  defaultTimezone?: string;
}

/** Builds a fresh MCP server with the vault tools. One per request (stateless). */
export function buildServer(vault: Vault, opts: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: "obsidian-github", version: VERSION });

  /** Finds a note's path: exact path first (cheap, one request), then Obsidian-style name lookup. */
  async function locate(input: string): Promise<{ path: string; snap?: Snapshot }> {
    const clean = input.trim().replace(/^\/+/, "");
    if (isNotePath(clean)) {
      const fresh = await vault.readFresh(clean);
      if (fresh.note) return { path: clean };
    }
    const snap = await vault.snapshot();
    return { path: vault.requireNote(snap, clean), snap };
  }

  // ---------------------------------------------------------------- reading

  server.registerTool(
    "vault_info",
    {
      title: "Vault overview",
      description:
        "Start here (or with check_setup on a new setup). Shows the vault's repository, current commit, note count, top folders, enabled community plugins, " +
        "daily-note settings and Kanban boards, and whether writing is allowed.",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () => vault.info(await vault.snapshot())),
  );

  server.registerTool(
    "check_setup",
    {
      title: "Check the setup",
      description:
        "Checks that the vault is ready to use: GitHub access, a private repository, where the vault folder is, " +
        "and whether the Obsidian Git plugin commits, pushes and pulls automatically. Each problem comes with the setting that fixes it. " +
        "Use it when the user is setting up, or when notes seem out of date.",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () => checkSetup(vault)),
  );

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description: "Lists note paths in the vault or in one folder. Hidden folders (.obsidian, .trash) are left out.",
      inputSchema: {
        folder: z.string().optional().describe("Folder path, e.g. 'Journal'. Omit for the whole vault."),
        recursive: z.boolean().optional().describe("Include subfolders (default true)"),
        include_attachments: z.boolean().optional().describe("Also list non-Markdown files (default false)"),
        limit: z.number().int().min(1).max(1000).optional().describe("Default 200"),
        offset: z.number().int().min(0).optional(),
      },
      annotations: READ,
    },
    guard(async ({ folder, recursive, include_attachments, limit, offset }) => {
      const snap = await vault.snapshot();
      const f = (folder ?? "").replace(/^\/+|\/+$/g, "");
      const all = snap.files.filter((p) => {
        if (!include_attachments && !isNotePath(p)) return false;
        if (!f) return recursive === false ? !p.includes("/") : true;
        if (!p.startsWith(f + "/")) return false;
        return recursive === false ? !p.slice(f.length + 1).includes("/") : true;
      });
      const start = offset ?? 0;
      const items = all.slice(start, start + (limit ?? 200));
      return { commit: snap.commit, total: all.length, offset: start, paths: items };
    }),
  );

  server.registerTool(
    "read_note",
    {
      title: "Read a note",
      description:
        "Reads a note from the latest commit: its text, frontmatter properties, tags and headings, plus `sha`. " +
        "Pass that `sha` as `expected_sha` to write_note/edit_note so you never overwrite a newer version.",
      inputSchema: {
        note: noteArg,
        max_chars: z.number().int().min(100).max(200000).optional().describe("Return at most this many characters (default 50000)"),
        offset: z.number().int().min(0).optional().describe("Character to start from, for long notes"),
      },
      annotations: READ,
    },
    guard(async ({ note, max_chars, offset }) => {
      const { path } = await locate(note);
      const { commit, note: n } = await vault.readFresh(path);
      if (!n) throw new UserError(`Note "${note}" not found.`);
      const fm = parseFrontmatter(n.text);
      const start = offset ?? 0;
      const max = max_chars ?? 50000;
      const content = n.text.slice(start, start + max);
      return {
        path,
        commit,
        sha: n.sha,
        frontmatter: fm.data,
        ...(fm.error ? { frontmatter_error: fm.error } : {}),
        tags: noteTags(n.text),
        headings: headings(n.text).map((h) => `${"#".repeat(h.level)} ${h.text}`),
        total_chars: n.text.length,
        ...(start > 0 || start + max < n.text.length ? { returned_range: [start, start + content.length] } : {}),
        content,
      };
    }),
  );

  server.registerTool(
    "search_notes",
    {
      title: "Search notes",
      description:
        "Full-text search across all notes (title matches rank highest). All words must match; use \"quotes\" for phrases. " +
        "Can also filter by folder, #tag (nested tags included) or a frontmatter property. Query may be omitted to filter only.",
      inputSchema: {
        query: z.string().optional().describe("Words to find, e.g. 'kanban \"daily review\"'"),
        folder: z.string().optional(),
        tag: z.string().optional().describe("Tag with or without '#', e.g. 'ideas'"),
        property: z.string().optional().describe("Frontmatter key that must be present, e.g. 'status'"),
        property_value: z.string().optional().describe("Value the property must have (case-insensitive)"),
        limit: z.number().int().min(1).max(100).optional().describe("Default 20"),
      },
      annotations: READ,
    },
    guard(async ({ query, folder, tag, property, property_value, limit }) => {
      const snap = await vault.snapshot();
      const res = search(snap, { query, folder, tag, property: property ? { key: property, value: property_value } : undefined, limit });
      return { commit: snap.commit, ...res };
    }),
  );

  server.registerTool(
    "list_tags",
    {
      title: "List tags",
      description: "All tags in the vault (frontmatter and inline #tags) with how many notes use each.",
      inputSchema: { limit: z.number().int().min(1).max(1000).optional().describe("Default 200") },
      annotations: READ,
    },
    guard(async ({ limit }) => {
      const snap = await vault.snapshot();
      const tags = tagCounts(snap);
      return { commit: snap.commit, total: tags.length, tags: tags.slice(0, limit ?? 200) };
    }),
  );

  server.registerTool(
    "get_links",
    {
      title: "Links and backlinks of a note",
      description:
        "Outgoing links of a note ([[wiki links]], ![[embeds]] and relative Markdown links), each resolved to a path or marked unresolved, " +
        "and backlinks: every note that links to it, with the line.",
      inputSchema: { note: noteArg, include_backlinks: z.boolean().optional().describe("Default true") },
      annotations: READ,
    },
    guard(async ({ note, include_backlinks }) => {
      const snap = await vault.snapshot();
      const path = vault.requireNote(snap, note);
      const outgoing = vault.outgoingLinks(snap, path).map((l) => ({
        kind: l.kind,
        target: l.target,
        ...(l.heading ? { heading: l.heading } : {}),
        ...(l.alias ? { alias: l.alias } : {}),
        resolved: l.resolved,
        line: l.line,
      }));
      return {
        path,
        commit: snap.commit,
        outgoing,
        unresolved: [...new Set(outgoing.filter((l) => !l.resolved).map((l) => l.target))],
        ...(include_backlinks === false ? {} : { backlinks: vault.backlinks(snap, path) }),
      };
    }),
  );

  server.registerTool(
    "read_kanban",
    {
      title: "Read a Kanban board",
      description:
        "Reads a board made with the Obsidian Kanban plugin: its lanes and cards in order (with index and checked state). " +
        "Use the lane names and card text or index with the kanban_* tools.",
      inputSchema: {
        board: noteArg,
        include_archive: z.boolean().optional().describe("List archived cards too (default: only their count)"),
      },
      annotations: READ,
    },
    guard(async ({ board, include_archive }) => {
      const { path } = await locate(board);
      const { commit, note } = await vault.readFresh(path);
      if (!note) throw new UserError(`Board "${board}" not found.`);
      return { path, commit, sha: note.sha, ...boardSummary(parseBoard(note.text), !!include_archive) };
    }),
  );

  server.registerTool(
    "get_daily_note",
    {
      title: "Get a daily note",
      description:
        "Finds the daily note for a date using the vault's Daily Notes settings (folder and file-name format). " +
        "Returns its path and content, or exists=false with the path it would have (create it with append_to_note + create_if_missing).",
      inputSchema: {
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD. Default: today"),
        timezone: z.string().optional().describe("IANA zone for 'today', e.g. 'Europe/Berlin'"),
      },
      annotations: READ,
    },
    guard(async ({ date, timezone }) => {
      const snap = await vault.snapshot();
      const { folder, format } = vault.dailyNoteSettings(snap);
      let y: number, m: number, d: number;
      if (date) [y, m, d] = date.split("-").map(Number) as [number, number, number];
      else {
        const tz = timezone || opts.defaultTimezone || "UTC";
        let parts: Intl.DateTimeFormatPart[];
        try {
          parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
        } catch {
          throw new UserError(`Unknown time zone "${tz}".`);
        }
        const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
        [y, m, d] = [get("year"), get("month"), get("day")];
      }
      const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      const name = formatMomentDate({ y, m, d, weekday }, format);
      const path = `${folder ? folder + "/" : ""}${name}.md`;
      const note = snap.notes.get(path);
      return { date: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`, path, exists: !!note, ...(note ? { sha: note.sha, content: note.text } : {}) };
    }),
  );

  server.registerTool(
    "recent_changes",
    {
      title: "Recent changes",
      description: "Latest commits on the vault branch (from any device), optionally only those touching one note.",
      inputSchema: {
        note: z.string().optional().describe("Only commits that changed this note path"),
        limit: z.number().int().min(1).max(100).optional().describe("Default 10"),
      },
      annotations: READ,
    },
    guard(async ({ note, limit }) => {
      const path = note ? (await locate(note)).path : undefined;
      return { commits: await vault.gh.recentCommits(limit ?? 10, path ? vault.toRepo(path) : undefined) };
    }),
  );

  // ---------------------------------------------------------------- writing

  const writeResult = (r: { commit: string; changed: string[] }, extra: Record<string, unknown> = {}) =>
    r.changed.length ? { committed: true, commit: r.commit, changed: r.changed, ...extra } : { committed: false, reason: "No change was needed.", ...extra };

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description: "Creates a new note as one commit. Fails if a note already exists at that path. Folders are created as needed.",
      inputSchema: {
        path: z.string().min(1).describe("Path from the vault root, ending in .md, e.g. 'Ideas/New idea.md'"),
        content: z.string().describe("Full Markdown content, frontmatter included if wanted"),
      },
      annotations: WRITE,
    },
    guard(async ({ path, content }) => {
      const p = checkWritablePath(path);
      const r = await vault.mutate([p], () => ({ changes: new Map([[p, content]]), message: `create ${p}` }), new Map([[p, null]]));
      return writeResult(r, { path: p });
    }),
  );

  server.registerTool(
    "write_note",
    {
      title: "Replace a note's whole content",
      description:
        "Overwrites an existing note with new content. Requires the `sha` from read_note; if the note changed since, nothing is written. " +
        "Prefer edit_note or append_to_note for small changes.",
      inputSchema: { note: noteArg, content: z.string(), expected_sha: shaArg },
      annotations: { ...WRITE, destructiveHint: true },
    },
    guard(async ({ note, content, expected_sha }) => {
      const { path } = await locate(note);
      const p = checkWritablePath(path);
      const r = await vault.mutate([p], () => ({ changes: new Map([[p, content]]), message: `rewrite ${p}` }), new Map([[p, expected_sha]]));
      return writeResult(r, { path: p });
    }),
  );

  server.registerTool(
    "append_to_note",
    {
      title: "Append to a note",
      description:
        "Adds text at the end of a note, or at the end of the section under a heading. Works on the latest version, so it is safe " +
        "even if the note changed since you read it. Can create the note (e.g. today's daily note).",
      inputSchema: {
        note: z.string().min(1).describe("Note path (e.g. 'Journal/2026-12-13.md') or name"),
        text: z.string().min(1),
        under_heading: z.string().optional().describe("Heading text, e.g. 'Tasks'. Omit to append at the end"),
        create_if_missing: z.boolean().optional().describe("Create the note if it doesn't exist (needs a full path ending in .md)"),
      },
      annotations: WRITE,
    },
    guard(async ({ note, text, under_heading, create_if_missing }) => {
      let path: string;
      try {
        path = (await locate(note)).path;
      } catch (e) {
        if (!create_if_missing) throw e;
        path = note.trim().replace(/^\/+/, "");
      }
      const p = checkWritablePath(path);
      const r = await vault.mutate([p], (cur) => {
        const existing = cur.get(p);
        if (!existing && !create_if_missing) throw new UserError(`Note "${p}" doesn't exist. Set create_if_missing to create it.`);
        const base = existing?.text ?? "";
        const next = under_heading ? appendUnderHeading(base, under_heading, text) : appendToEnd(base, text);
        return { changes: new Map([[p, next]]), message: `${existing ? "append to" : "create"} ${p}` };
      });
      return writeResult(r, { path: p });
    }),
  );

  server.registerTool(
    "edit_note",
    {
      title: "Edit text in a note",
      description:
        "Replaces an exact piece of text in a note (like find and replace). `old_text` must appear exactly once unless replace_all is set. " +
        "Works on the latest version; give expected_sha to also refuse if anything else in the note changed.",
      inputSchema: {
        note: noteArg,
        old_text: z.string().min(1).describe("Exact text to find, including whitespace"),
        new_text: z.string().describe("Replacement (empty string deletes it)"),
        replace_all: z.boolean().optional(),
        expected_sha: shaArg.optional(),
      },
      annotations: WRITE,
    },
    guard(async ({ note, old_text, new_text, replace_all, expected_sha }) => {
      const { path } = await locate(note);
      const p = checkWritablePath(path);
      let replaced = 0;
      const r = await vault.mutate(
        [p],
        (cur) => {
          const n = cur.get(p);
          if (!n) throw new UserError(`Note "${p}" not found.`);
          const parts = n.text.split(old_text);
          replaced = parts.length - 1;
          if (replaced === 0) throw new UserError(`old_text was not found in "${p}". Read the note again and copy the text exactly.`);
          if (replaced > 1 && !replace_all) throw new UserError(`old_text appears ${replaced} times in "${p}". Add surrounding text to make it unique, or set replace_all.`);
          return { changes: new Map([[p, parts.join(new_text)]]), message: `edit ${p}` };
        },
        expected_sha ? new Map([[p, expected_sha]]) : undefined,
      );
      return writeResult(r, { path: p, replacements: replaced });
    }),
  );

  server.registerTool(
    "update_frontmatter",
    {
      title: "Update properties (frontmatter) and tags",
      description:
        "Sets or removes frontmatter properties and adds or removes tags in the `tags` property, keeping the rest of the YAML as written. " +
        "Works on the latest version of the note.",
      inputSchema: {
        note: noteArg,
        set: z.record(z.string(), z.any()).optional().describe("Properties to set, e.g. {\"status\": \"done\", \"rating\": 4}"),
        remove: z.array(z.string()).optional().describe("Property names to delete"),
        add_tags: z.array(z.string()).optional().describe("Tags to add to the `tags` property, without '#'"),
        remove_tags: z.array(z.string()).optional().describe("Tags to remove from the `tags` property"),
        expected_sha: shaArg.optional(),
      },
      annotations: WRITE,
    },
    guard(async ({ note, set, remove, add_tags, remove_tags, expected_sha }) => {
      const { path } = await locate(note);
      const p = checkWritablePath(path);
      let frontmatter: Record<string, unknown> = {};
      const r = await vault.mutate(
        [p],
        (cur) => {
          const n = cur.get(p);
          if (!n) throw new UserError(`Note "${p}" not found.`);
          const next = updateFrontmatter(n.text, { set, remove, addTags: add_tags, removeTags: remove_tags });
          frontmatter = parseFrontmatter(next).data;
          return { changes: new Map([[p, next]]), message: `update properties of ${p}` };
        },
        expected_sha ? new Map([[p, expected_sha]]) : undefined,
      );
      return writeResult(r, { path: p, frontmatter });
    }),
  );

  server.registerTool(
    "move_note",
    {
      title: "Move or rename a note",
      description:
        "Moves or renames a note and, by default, updates [[links]] and Markdown links to it in other notes, all in one commit " +
        "(as Obsidian does when you rename a file).",
      inputSchema: {
        note: noteArg,
        to: z.string().min(1).describe("New path from the vault root, ending in .md"),
        update_links: z.boolean().optional().describe("Default true"),
      },
      annotations: WRITE,
    },
    guard(async ({ note, to, update_links }) => {
      const snap = await vault.snapshot();
      const from = checkWritablePath(vault.requireNote(snap, note));
      const dest = checkWritablePath(to);
      if (from === dest) throw new UserError("The note is already at that path.");
      if (snap.files.includes(dest)) throw new UserError(`"${dest}" already exists.`);
      const linkers = update_links === false ? [] : [...new Set(vault.backlinks(snap, from).map((b) => b.from))];
      const newName = basename(dest).toLowerCase();
      const nameUnique = !snap.files.some((f) => f !== from && basename(f).toLowerCase() === newName);
      const r = await vault.mutate(
        [from, dest, ...linkers],
        (cur) => {
          const src = cur.get(from);
          if (!src) throw new UserError(`"${from}" no longer exists.`);
          const changes = new Map<string, string | null>([[from, null]]);
          let selfText = src.text;
          // Links inside the moved note that are relative Markdown links need the new location.
          selfText = vault.rewriteLinks(snap, from, selfText, from, dest, nameUnique);
          changes.set(dest, selfText);
          for (const l of linkers) {
            const n = cur.get(l);
            if (n) changes.set(l, vault.rewriteLinks(snap, l, n.text, from, dest, nameUnique));
          }
          const updated = [...changes].filter(([p, t]) => p !== from && p !== dest && t !== cur.get(p)?.text).length;
          return { changes, message: `move ${from} -> ${dest}${updated ? ` (links updated in ${updated} notes)` : ""}` };
        },
        new Map([[dest, null]]),
      );
      return writeResult(r, { from, to: dest, notes_with_updated_links: r.changed.filter((p) => p !== from && p !== dest) });
    }),
  );

  // ---------------------------------------------------------------- Kanban

  const boardWrite = async (
    board: string,
    expected_sha: string | undefined,
    op: (text: string) => string,
    message: string,
  ) => {
    const { path } = await locate(board);
    const p = checkWritablePath(path);
    let summary: unknown;
    const r = await vault.mutate(
      [p],
      (cur) => {
        const n = cur.get(p);
        if (!n) throw new UserError(`Board "${p}" not found.`);
        const next = op(n.text);
        summary = boardSummary(parseBoard(next), false);
        return { changes: new Map([[p, next]]), message: `${message} in ${p}` };
      },
      expected_sha ? new Map([[p, expected_sha]]) : undefined,
    );
    return writeResult(r, { board: p, ...(summary as object) });
  };

  server.registerTool(
    "kanban_add_card",
    {
      title: "Add a Kanban card",
      description: "Adds a card to a lane of an Obsidian Kanban board (at the end, or at a position). Cards in a lane marked Complete are checked.",
      inputSchema: {
        board: noteArg,
        lane: z.string().min(1).describe("Lane name as shown by read_kanban (emoji optional)"),
        text: z.string().min(1).describe("Card text; extra lines become the card's body"),
        position: z.number().int().min(0).optional().describe("0 = top of the lane. Default: bottom"),
        checked: z.boolean().optional(),
        expected_sha: shaArg.optional(),
      },
      annotations: WRITE,
    },
    guard(async ({ board, lane, text, position, checked, expected_sha }) =>
      boardWrite(board, expected_sha, (t) => addCard(t, lane, text, position, checked), `kanban: add "${short(text)}" to ${short(lane, 30)}`),
    ),
  );

  server.registerTool(
    "kanban_move_card",
    {
      title: "Move a Kanban card",
      description:
        "Moves a card to another lane (or another position). Find the card by its text (exact, or a unique part of it), " +
        "or by from_lane + index from read_kanban. Moving into a lane marked Complete checks it, as the plugin does.",
      inputSchema: {
        board: noteArg,
        card: z.string().optional().describe("Card text or a unique part of it"),
        from_lane: z.string().optional().describe("Lane the card is in (narrows the match; required with index)"),
        index: z.number().int().min(0).optional().describe("Card index within from_lane"),
        to_lane: z.string().min(1),
        position: z.number().int().min(0).optional().describe("0 = top. Default: bottom"),
        checked: z.boolean().optional().describe("Force the checkbox state"),
        expected_sha: shaArg.optional().describe("Board sha from read_kanban; recommended when using index"),
      },
      annotations: WRITE,
    },
    guard(async ({ board, card, from_lane, index, to_lane, position, checked, expected_sha }) =>
      boardWrite(
        board,
        expected_sha,
        (t) => moveCard(t, { card, lane: from_lane, index }, to_lane, position, checked),
        `kanban: move "${short(card ?? `${from_lane} #${index}`)}" to ${short(to_lane, 30)}`,
      ),
    ),
  );

  server.registerTool(
    "kanban_update_card",
    {
      title: "Edit, check, archive or delete a Kanban card",
      description:
        "Changes one card: new text, checked/unchecked, move it to the board's Archive, or delete it. Find it like kanban_move_card.",
      inputSchema: {
        board: noteArg,
        card: z.string().optional(),
        lane: z.string().optional(),
        index: z.number().int().min(0).optional(),
        new_text: z.string().optional(),
        checked: z.boolean().optional(),
        archive: z.boolean().optional().describe("Move the card to the Archive section"),
        delete: z.boolean().optional().describe("Remove the card from the board"),
        expected_sha: shaArg.optional(),
      },
      annotations: { ...WRITE, destructiveHint: true },
    },
    guard(async ({ board, card, lane, index, new_text, checked, archive, delete: del, expected_sha }) => {
      const ref = { card, lane, index };
      const label = short(card ?? `${lane} #${index}`);
      if (archive && del) throw new UserError("Choose either archive or delete, not both.");
      if (archive) return boardWrite(board, expected_sha, (t) => archiveCard(t, ref), `kanban: archive "${label}"`);
      if (del) return boardWrite(board, expected_sha, (t) => editCard(t, ref, { remove: true }), `kanban: delete "${label}"`);
      if (new_text === undefined && checked === undefined) throw new UserError("Nothing to change: give new_text, checked, archive or delete.");
      return boardWrite(board, expected_sha, (t) => editCard(t, ref, { newText: new_text, checked }), `kanban: update "${label}"`);
    }),
  );

  return server;
}

// Re-exported for tests.
export { extractLinks };
