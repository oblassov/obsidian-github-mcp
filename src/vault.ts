// The vault as seen through GitHub: snapshots for reading, careful commits for writing.
import { GitHub, gitBlobSha } from "./github.js";
import { readTarGz } from "./tar.js";
import {
  extractLinks,
  noteTags,
  parseFrontmatter,
  splitFrontmatter,
  UserError,
  parseWikiInner,
  maskCode,
} from "./markdown.js";
import { isKanban } from "./kanban.js";

export interface Note {
  path: string;
  text: string;
  sha: string;
}

export interface Snapshot {
  commit: string;
  notes: Map<string, Note>;
  /** Every file in the vault (attachments too), excluding hidden folders. */
  files: string[];
  config: Map<string, string>;
  /** Hidden files in the vault (.obsidian, .trash, ...), names only. */
  hidden: string[];
  /** Folders in the repository that contain an .obsidian folder (possible vault roots, "" = root). */
  vaultRoots: string[];
}

export interface VaultOptions {
  /** Folder inside the repo that holds the vault ("" = repo root). */
  root?: string;
  readOnly?: boolean;
  commitPrefix?: string;
  author?: { name: string; email: string };
}

export class ConflictError extends UserError {}

const MAX_ATTEMPTS = 3;
const dec = new TextDecoder();

// Snapshots are cached per isolate/process and keyed by commit, so they never go stale:
// a new commit on the branch simply means a new key.
const cache = new Map<string, Snapshot>();
const CACHE_SIZE = 3;

export const isNotePath = (p: string) => p.toLowerCase().endsWith(".md");
const isHidden = (p: string) => p.split("/").some((seg) => seg.startsWith("."));

export function basename(p: string): string {
  const name = p.slice(p.lastIndexOf("/") + 1);
  return isNotePath(name) ? name.slice(0, -3) : name;
}

export function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

/** Validates a vault-relative path that a tool wants to write. */
export function checkWritablePath(p: string): string {
  const path = p.trim().replace(/^\/+/, "").replace(/\\/g, "/");
  if (!path) throw new UserError("Path is empty.");
  if (path.split("/").some((s) => s === ".." || s === "." || s === "")) throw new UserError(`"${p}" is not a valid vault path.`);
  if (isHidden(path)) throw new UserError(`Writing to hidden folders (like .obsidian or .git) is not allowed: "${p}".`);
  if (!isNotePath(path)) throw new UserError(`Only Markdown notes (.md) can be written: "${p}".`);
  return path;
}

function relativePath(fromDir: string, to: string): string {
  const a = fromDir ? fromDir.split("/") : [];
  const b = to.split("/");
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/");
}

function joinPath(dir: string, rel: string): string {
  const parts = dir ? dir.split("/") : [];
  for (const seg of rel.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== "." && seg !== "") parts.push(seg);
  }
  return parts.join("/");
}

export class Vault {
  readonly readOnly: boolean;
  private readonly root: string;
  private readonly prefix: string;

  constructor(readonly gh: GitHub, private readonly opts: VaultOptions = {}) {
    this.root = (opts.root ?? "").replace(/^\/+|\/+$/g, "");
    this.readOnly = !!opts.readOnly;
    this.prefix = opts.commitPrefix ?? "vault: ";
  }

  toRepo(p: string) {
    return this.root ? `${this.root}/${p}` : p;
  }

  private fromRepo(p: string): string | null {
    if (!this.root) return p;
    return p.startsWith(this.root + "/") ? p.slice(this.root.length + 1) : null;
  }

  async head(): Promise<string> {
    return this.gh.headSha();
  }

  /** Whole-vault view at the branch head (notes' text + all file paths), cached by commit. */
  async snapshot(commit?: string): Promise<Snapshot> {
    const sha = commit ?? (await this.head());
    const key = `${this.gh.owner}/${this.gh.repo}/${this.root}@${sha}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const stream = await this.gh.tarball(sha);
    const entries = await readTarGz(stream, (repoPath) => {
      const p = this.fromRepo(repoPath);
      if (p === null) return false;
      return (
        (isNotePath(p) && !isHidden(p)) ||
        (p.startsWith(".obsidian/") && p.endsWith(".json") && !p.includes("/plugins/")) ||
        p === ".obsidian/plugins/obsidian-git/data.json"
      );
    });
    const notes = new Map<string, Note>();
    const files: string[] = [];
    const config = new Map<string, string>();
    const hidden: string[] = [];
    const roots = new Set<string>();
    for (const e of entries) {
      const m = /^(?:(.*)\/)?\.obsidian\//.exec(e.path);
      if (m) roots.add(m[1] ?? "");
      const p = this.fromRepo(e.path);
      if (p === null) continue;
      if (p.startsWith(".obsidian/") && e.data) config.set(p, dec.decode(e.data));
      if (isHidden(p)) {
        hidden.push(p);
        continue;
      }
      files.push(p);
      if (e.data && isNotePath(p)) notes.set(p, { path: p, text: dec.decode(e.data), sha: await gitBlobSha(e.data) });
    }
    files.sort((a, b) => a.localeCompare(b));
    const snap: Snapshot = { commit: sha, notes, files, config, hidden, vaultRoots: [...roots].sort() };
    cache.set(key, snap);
    while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
    return snap;
  }

  /**
   * Resolves what the user or model typed ("Inbox", "Ideas/Blender Ideas", "Ideas/Blender Ideas.md")
   * to a note path, the way Obsidian resolves [[links]]: exact path first, then by file name.
   */
  resolve(snap: Snapshot, input: string, fromPath?: string): string | null {
    const raw = input.trim().replace(/^\/+/, "").replace(/\\/g, "/");
    if (!raw) return null;
    const candidates = [raw, `${raw}.md`];
    for (const c of candidates) if (snap.notes.has(c) || snap.files.includes(c)) return c;
    const lower = raw.toLowerCase().replace(/\.md$/, "");
    const byPath = snap.files.filter((f) => {
      const fl = f.toLowerCase();
      const noExt = isNotePath(fl) ? fl.slice(0, -3) : fl;
      return noExt === lower || noExt.endsWith("/" + lower) || fl === lower || fl.endsWith("/" + lower);
    });
    if (byPath.length === 0) return null;
    if (byPath.length === 1) return byPath[0]!;
    // Several files share the name: prefer notes, then the one closest to the linking note, then the shortest path.
    const notesFirst = byPath.filter(isNotePath).length ? byPath.filter(isNotePath) : byPath;
    if (fromPath) {
      const dir = dirname(fromPath);
      const same = notesFirst.find((f) => dirname(f) === dir);
      if (same) return same;
    }
    return [...notesFirst].sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length)[0]!;
  }

  /** Like resolve(), but for a tool argument: errors helpfully instead of returning null. */
  requireNote(snap: Snapshot, input: string): string {
    const p = this.resolve(snap, input);
    if (!p || !snap.notes.has(p)) {
      const q = input.toLowerCase().replace(/\.md$/, "");
      const near = [...snap.notes.keys()].filter((n) => n.toLowerCase().includes(q)).slice(0, 8);
      throw new UserError(`Note "${input}" not found.${near.length ? ` Did you mean: ${near.join(" | ")}` : ""}`);
    }
    return p;
  }

  /** Reads one note fresh from the branch head (not from the snapshot). */
  async readFresh(path: string): Promise<{ commit: string; note: Note | null }> {
    const commit = await this.head();
    const f = await this.gh.fileAt(commit, this.toRepo(path));
    return { commit, note: f ? { path, text: f.text, sha: f.sha } : null };
  }

  // ---- Links -------------------------------------------------------------------------------

  outgoingLinks(snap: Snapshot, path: string) {
    const note = snap.notes.get(path)!;
    return extractLinks(note.text).map((l) => {
      const target = l.kind === "markdown" ? joinPath(dirname(path), l.target) : l.target;
      const resolved = target ? this.resolve(snap, target, path) : path; // [[#Heading]] points at itself
      return { ...l, resolved };
    });
  }

  backlinks(snap: Snapshot, path: string) {
    const out: Array<{ from: string; line: number; context: string }> = [];
    for (const [p, note] of snap.notes) {
      if (p === path) continue;
      const lines = note.text.split("\n");
      for (const l of this.outgoingLinks(snap, p)) {
        if (l.resolved === path) out.push({ from: p, line: l.line, context: lines[l.line - 1]!.trim().slice(0, 200) });
      }
    }
    return out;
  }

  /** Rewrites links in `text` (a note at `notePath`) that point to `oldPath` so they point to `newPath`. */
  rewriteLinks(snap: Snapshot, notePath: string, text: string, oldPath: string, newPath: string, newNameUnique: boolean): string {
    const masked = maskCode(text);
    const newWikiTarget = newNameUnique ? basename(newPath) : newPath.replace(/\.md$/i, "");
    let out = "";
    let last = 0;
    const edits: Array<{ start: number; end: number; replacement: string }> = [];
    for (const m of masked.matchAll(/(!?)\[\[([^\[\]\n]+?)\]\]/g)) {
      const inner = text.slice(m.index! + m[1]!.length + 2, m.index! + m[0].length - 2);
      const parsed = parseWikiInner(inner);
      if (!parsed.target) continue;
      if (this.resolve(snap, parsed.target, notePath) !== oldPath) continue;
      const rebuilt = newWikiTarget + (parsed.heading !== undefined ? `#${parsed.heading}` : "") + (parsed.alias !== undefined ? `|${parsed.alias}` : "");
      edits.push({ start: m.index!, end: m.index! + m[0].length, replacement: `${m[1]}[[${rebuilt}]]` });
    }
    for (const m of masked.matchAll(/(!?)\[([^\]\n]*)\]\(([^)\s]+)\)/g)) {
      const href = text.slice(m.index! + m[0].length - 1 - m[3]!.length, m.index! + m[0].length - 1);
      if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#")) continue;
      const hash = href.indexOf("#");
      const target = hash >= 0 ? href.slice(0, hash) : href;
      let decoded = target;
      try {
        decoded = decodeURIComponent(target);
      } catch {
        /* keep */
      }
      if (joinPath(dirname(notePath), decoded) !== oldPath && this.resolve(snap, decoded, notePath) !== oldPath) continue;
      const rel = relativePath(dirname(notePath), newPath).split("/").map(encodeURIComponent).join("/");
      const newHref = rel + (hash >= 0 ? href.slice(hash) : "");
      const textPart = text.slice(m.index!, m.index! + m[0].length - 1 - m[3]!.length);
      edits.push({ start: m.index!, end: m.index! + m[0].length, replacement: `${textPart}${newHref})` });
    }
    edits.sort((a, b) => a.start - b.start);
    for (const e of edits) {
      out += text.slice(last, e.start) + e.replacement;
      last = e.end;
    }
    return out + text.slice(last);
  }

  // ---- Writing -----------------------------------------------------------------------------

  /**
   * The one way this server writes. Reads the given files at the branch head, lets `apply` compute
   * the new contents, and commits them in a single commit that is fast-forwarded onto the branch.
   * - `expected`: blob shas the caller saw; if a file changed since, nothing is written.
   * - If someone else pushed in between (e.g. Obsidian Git), it re-reads and re-applies, up to 3 times.
   */
  async mutate(
    paths: string[],
    apply: (current: Map<string, Note | null>, commit: string) => { changes: Map<string, string | null>; message: string },
    expected?: Map<string, string | null>,
  ): Promise<{ commit: string; changed: string[] }> {
    if (this.readOnly) throw new UserError("This server is in read-only mode (READ_ONLY is set).");
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const head = await this.head();
      const current = new Map<string, Note | null>();
      for (const p of paths) {
        const f = await this.gh.fileAt(head, this.toRepo(p));
        current.set(p, f ? { path: p, text: f.text, sha: f.sha } : null);
      }
      for (const [p, sha] of expected ?? []) {
        const now = current.get(p)?.sha ?? null;
        if (now !== sha) {
          throw new ConflictError(
            now === null
              ? `"${p}" was deleted or moved since you read it. Nothing was written.`
              : sha === null
                ? `"${p}" already exists. Nothing was written.`
                : `"${p}" changed since you read it (someone edited or synced it). Nothing was written; read it again and redo the change.`,
          );
        }
      }
      const { changes, message } = apply(current, head);
      const effective = new Map([...changes].filter(([p, c]) => (current.get(p)?.text ?? null) !== c));
      if (effective.size === 0) return { commit: head, changed: [] };
      const repoChanges = new Map([...effective].map(([p, c]) => [this.toRepo(p), c]));
      const commit = await this.gh.commitFiles(head, repoChanges, this.prefix + message, this.opts.author);
      if (commit) return { commit, changed: [...effective.keys()] };
    }
    throw new ConflictError("The branch kept moving while writing (another device is pushing). Nothing was written; try again in a minute.");
  }

  // ---- Vault-level facts -------------------------------------------------------------------

  info(snap: Snapshot) {
    const json = (p: string) => {
      try {
        return JSON.parse(snap.config.get(p) ?? "null");
      } catch {
        return null;
      }
    };
    const folders = new Map<string, number>();
    for (const p of snap.notes.keys()) {
      const top = p.includes("/") ? p.slice(0, p.indexOf("/")) : "(root)";
      folders.set(top, (folders.get(top) ?? 0) + 1);
    }
    return {
      repository: `${this.gh.owner}/${this.gh.repo}`,
      vault_folder: this.root || "(repository root)",
      commit: snap.commit,
      read_only: this.readOnly,
      notes: snap.notes.size,
      other_files: snap.files.length - snap.notes.size,
      top_folders: Object.fromEntries([...folders].sort((a, b) => b[1] - a[1])),
      community_plugins: json(".obsidian/community-plugins.json"),
      daily_notes: json(".obsidian/daily-notes.json"),
      kanban_boards: [...snap.notes.values()].filter((n) => isKanban(n.text)).map((n) => n.path),
    };
  }

  get vaultFolder(): string {
    return this.root;
  }

  dailyNoteSettings(snap: Snapshot): { folder: string; format: string } {
    let cfg: { folder?: string; format?: string } = {};
    try {
      cfg = JSON.parse(snap.config.get(".obsidian/daily-notes.json") ?? "{}");
    } catch {
      /* defaults */
    }
    return { folder: (cfg.folder ?? "").replace(/^\/+|\/+$/g, ""), format: cfg.format || "YYYY-MM-DD" };
  }

  noteSummary(note: Note) {
    const fm = parseFrontmatter(note.text);
    return {
      path: note.path,
      sha: note.sha,
      frontmatter: fm.data,
      ...(fm.error ? { frontmatter_error: fm.error } : {}),
      tags: noteTags(note.text),
      chars: note.text.length,
      body_starts_at_char: splitFrontmatter(note.text).bodyOffset,
    };
  }
}
