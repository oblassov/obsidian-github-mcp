// Obsidian-flavoured Markdown helpers: frontmatter, tags, links, headings.
import { parseDocument, isSeq, isScalar, YAMLSeq } from "yaml";

export interface SplitNote {
  /** Raw YAML between the --- fences, or null when the note has no frontmatter. */
  yaml: string | null;
  /** Everything after the closing fence (or the whole note). */
  body: string;
  /** Number of characters before the body starts. */
  bodyOffset: number;
}

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

export function splitFrontmatter(text: string): SplitNote {
  const m = FM_RE.exec(text);
  if (!m) return { yaml: null, body: text, bodyOffset: 0 };
  return { yaml: m[1] ?? "", body: text.slice(m[0].length), bodyOffset: m[0].length };
}

/** Parses frontmatter into plain JS. Invalid YAML is reported, not thrown. */
export function parseFrontmatter(text: string): { data: Record<string, unknown>; error?: string } {
  const { yaml } = splitFrontmatter(text);
  if (yaml === null || yaml.trim() === "") return { data: {} };
  const doc = parseDocument(yaml, { schema: "core", prettyErrors: false });
  if (doc.errors.length) return { data: {}, error: doc.errors[0]!.message };
  const js = doc.toJS();
  return { data: js && typeof js === "object" && !Array.isArray(js) ? (js as Record<string, unknown>) : {} };
}

function normalizeTagList(value: unknown): string[] {
  if (value == null) return [];
  const raw = Array.isArray(value) ? value : String(value).split(/[,\s]+/);
  return raw
    .map((t) => String(t ?? "").trim().replace(/^#/, ""))
    .filter((t) => t.length > 0);
}

/** Removes fenced code blocks, inline code and %% comments so tags/links inside them are ignored. */
export function stripCode(body: string): string {
  return body
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "")
    .replace(/%%[\s\S]*?%%/g, "")
    .replace(/`[^`\n]*`/g, "");
}

const INLINE_TAG_RE = /(?:^|[\s(,;])#([\p{L}\p{N}_\/-]+)/gu;

export function inlineTags(body: string): string[] {
  const out: string[] = [];
  for (const m of stripCode(body).matchAll(INLINE_TAG_RE)) {
    const tag = m[1]!;
    if (/^[\d\/_-]+$/.test(tag)) continue; // Obsidian needs at least one non-numeric character
    out.push(tag);
  }
  return out;
}

/** All tags of a note (frontmatter `tags`/`tag` plus inline #tags), without '#', de-duplicated case-insensitively. */
export function noteTags(text: string): string[] {
  const { body } = splitFrontmatter(text);
  const { data } = parseFrontmatter(text);
  const all = [...normalizeTagList(data.tags), ...normalizeTagList(data.tag), ...inlineTags(body)];
  const seen = new Map<string, string>();
  for (const t of all) if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
  return [...seen.values()];
}

export interface RawLink {
  kind: "wiki" | "embed" | "markdown";
  /** Link target as written, without #heading or |alias. */
  target: string;
  heading?: string;
  alias?: string;
  /** 1-based line number in the note. */
  line: number;
}

const WIKI_RE = /(!?)\[\[([^\[\]\n]+?)\]\]/g;
const MD_LINK_RE = /(!?)\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

function lineAt(text: string, index: number): number {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

export function parseWikiInner(inner: string): { target: string; heading?: string; alias?: string } {
  let rest = inner;
  let alias: string | undefined;
  const pipe = rest.indexOf("|");
  if (pipe >= 0) {
    alias = rest.slice(pipe + 1).trim();
    rest = rest.slice(0, pipe);
  }
  let heading: string | undefined;
  const hash = rest.indexOf("#");
  if (hash >= 0) {
    heading = rest.slice(hash + 1).trim();
    rest = rest.slice(0, hash);
  }
  return { target: rest.trim(), heading, alias };
}

/** Internal links in a note: [[wiki]], ![[embeds]] and [text](relative/path.md). External URLs are skipped. */
export function extractLinks(text: string): RawLink[] {
  const masked = maskCode(text);
  const links: RawLink[] = [];
  for (const m of masked.matchAll(WIKI_RE)) {
    const parsed = parseWikiInner(m[2]!);
    links.push({ kind: m[1] ? "embed" : "wiki", ...parsed, line: lineAt(text, m.index!) });
  }
  for (const m of masked.matchAll(MD_LINK_RE)) {
    const href = m[3]!;
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#")) continue;
    let target = href;
    let heading: string | undefined;
    const hash = target.indexOf("#");
    if (hash >= 0) {
      heading = safeDecode(target.slice(hash + 1));
      target = target.slice(0, hash);
    }
    target = safeDecode(target).replace(/^<|>$/g, "");
    if (!target) continue;
    links.push({ kind: "markdown", target, heading, alias: m[2] || undefined, line: lineAt(text, m.index!) });
  }
  return links.sort((a, b) => a.line - b.line);
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Replaces code spans/blocks with spaces of the same length so indexes stay valid. */
export function maskCode(text: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  return text
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, blank)
    .replace(/`[^`\n]*`/g, blank);
}

export interface Heading {
  level: number;
  text: string;
  /** 0-based line index. */
  line: number;
}

export function headings(text: string): Heading[] {
  const lines = maskCode(text).split("\n");
  const out: Heading[] = [];
  const { bodyOffset } = splitFrontmatter(text);
  const fmLines = bodyOffset ? text.slice(0, bodyOffset).split("\n").length - 1 : 0;
  lines.forEach((l, i) => {
    if (i < fmLines) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
    if (m) out.push({ level: m[1]!.length, text: m[2]!, line: i });
  });
  return out;
}

/** Inserts `addition` at the end of the section under `heading` (before the next heading of the same or higher level). */
export function appendUnderHeading(text: string, heading: string, addition: string): string {
  const hs = headings(text);
  const wanted = heading.replace(/^#+\s*/, "").trim().toLowerCase();
  const matches = hs.filter((h) => h.text.trim().toLowerCase() === wanted);
  if (matches.length === 0) throw new UserError(`Heading "${heading}" not found. Headings: ${hs.map((h) => h.text).join(" | ") || "(none)"}`);
  if (matches.length > 1) throw new UserError(`Heading "${heading}" appears ${matches.length} times; make it unique first.`);
  const h = matches[0]!;
  const next = hs.find((x) => x.line > h.line && x.level <= h.level);
  const lines = text.split("\n");
  let end = next ? next.line : lines.length;
  // Insert after the last non-blank line of the section, keeping the blank lines before the next heading.
  let insertAt = end;
  while (insertAt > h.line + 1 && lines[insertAt - 1]!.trim() === "") insertAt--;
  const block = addition.replace(/\n+$/, "").split("\n");
  lines.splice(insertAt, 0, ...block);
  return lines.join("\n");
}

export function appendToEnd(text: string, addition: string): string {
  if (text === "") return addition.endsWith("\n") ? addition : addition + "\n";
  const base = text.endsWith("\n") ? text : text + "\n";
  const add = addition.endsWith("\n") ? addition : addition + "\n";
  return base + add;
}

export interface FrontmatterChange {
  set?: Record<string, unknown>;
  remove?: string[];
  addTags?: string[];
  removeTags?: string[];
}

/** Applies frontmatter changes, keeping the rest of the YAML (order, comments, blank lines) as written. */
export function updateFrontmatter(text: string, change: FrontmatterChange): string {
  const split = splitFrontmatter(text);
  const doc = parseDocument(split.yaml ?? "", { schema: "core" });
  if (doc.errors.length) throw new UserError(`This note's frontmatter is not valid YAML (${doc.errors[0]!.message}); fix it by hand first.`);
  if (doc.contents == null) doc.contents = doc.createNode({}) as never;
  for (const [k, v] of Object.entries(change.set ?? {})) {
    if (k === "tags" && (change.addTags?.length || change.removeTags?.length)) continue;
    doc.set(k, v);
  }
  for (const k of change.remove ?? []) doc.delete(k);
  if (change.addTags?.length || change.removeTags?.length) {
    const current = doc.get("tags", true);
    let list: string[] = [];
    if (isSeq(current)) list = (current as YAMLSeq).items.map((i) => String(isScalar(i) ? i.value : i));
    else if (isScalar(current) && current.value != null) list = normalizeTagList(current.value);
    else if (change.set && "tags" in change.set) list = normalizeTagList(change.set.tags);
    const strip = (t: string) => t.replace(/^#/, "").trim();
    const removeSet = new Set((change.removeTags ?? []).map((t) => strip(t).toLowerCase()));
    list = list.map(strip).filter((t) => t && !removeSet.has(t.toLowerCase()));
    for (const t of (change.addTags ?? []).map(strip)) if (t && !list.some((x) => x.toLowerCase() === t.toLowerCase())) list.push(t);
    if (list.length) doc.set("tags", doc.createNode(list));
    else doc.delete("tags");
  }
  let yamlText = doc.toString({ lineWidth: 0 }).replace(/\n+$/, "");
  if (yamlText === "{}") yamlText = "";
  if (yamlText === "") {
    // All keys removed: drop the frontmatter block entirely.
    return split.yaml === null ? text : split.body;
  }
  return `---\n${yamlText}\n---\n${split.yaml === null ? text : split.body}`;
}

/** An error whose message is safe and useful to show to the model as-is. */
export class UserError extends Error {}

/** Minimal moment.js-style date formatting for Obsidian's daily-note file names. */
export function formatMomentDate(date: { y: number; m: number; d: number; weekday: number }, fmt: string): string {
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const ord = (n: number) => {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0])!;
  };
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const tokens: Record<string, () => string> = {
    YYYY: () => String(date.y),
    YY: () => pad(date.y % 100),
    MMMM: () => MONTHS[date.m - 1]!,
    MMM: () => MONTHS[date.m - 1]!.slice(0, 3),
    MM: () => pad(date.m),
    M: () => String(date.m),
    Do: () => ord(date.d),
    DD: () => pad(date.d),
    D: () => String(date.d),
    dddd: () => DAYS[date.weekday]!,
    ddd: () => DAYS[date.weekday]!.slice(0, 3),
    dd: () => DAYS[date.weekday]!.slice(0, 2),
    d: () => String(date.weekday),
  };
  return fmt.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|Do|DD|D|dddd|ddd|dd|d/g, (tok, literal) =>
    literal !== undefined ? literal : tokens[tok]!(),
  );
}
