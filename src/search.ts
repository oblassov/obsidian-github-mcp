// Simple, dependency-free full-text search over a snapshot.
import type { Snapshot } from "./vault.js";
import { basename } from "./vault.js";
import { noteTags, parseFrontmatter } from "./markdown.js";

export interface SearchOptions {
  query?: string;
  folder?: string;
  tag?: string;
  property?: { key: string; value?: string };
  limit?: number;
}

/** Splits a query into lowercase terms; "quoted phrases" stay together. */
export function terms(query: string): string[] {
  const out: string[] = [];
  for (const m of query.matchAll(/"([^"]+)"|(\S+)/g)) {
    const t = (m[1] ?? m[2] ?? "").toLowerCase().trim();
    if (t) out.push(t);
  }
  return out;
}

function count(hay: string, needle: string): number {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i >= 0 && n < 50) {
    n++;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}

function snippet(text: string, needle: string, width = 160): string {
  const i = text.toLowerCase().indexOf(needle);
  if (i < 0) return text.slice(0, width).replace(/\s+/g, " ").trim();
  const start = Math.max(0, i - Math.floor(width / 3));
  const s = text.slice(start, start + width).replace(/\s+/g, " ").trim();
  return (start > 0 ? "…" : "") + s + (start + width < text.length ? "…" : "");
}

function tagMatches(tags: string[], wanted: string): boolean {
  const w = wanted.replace(/^#/, "").toLowerCase();
  // Obsidian nested tags: searching "project" also finds "project/alpha".
  return tags.some((t) => t.toLowerCase() === w || t.toLowerCase().startsWith(w + "/"));
}

function propertyMatches(data: Record<string, unknown>, key: string, value?: string): boolean {
  const entry = Object.entries(data).find(([k]) => k.toLowerCase() === key.toLowerCase());
  if (!entry) return false;
  if (value === undefined) return true;
  const v = entry[1];
  const values = Array.isArray(v) ? v : [v];
  return values.some((x) => String(x).toLowerCase() === value.toLowerCase() || String(x).toLowerCase().includes(value.toLowerCase()));
}

export function search(snap: Snapshot, opts: SearchOptions) {
  const qs = terms(opts.query ?? "");
  const folder = (opts.folder ?? "").replace(/^\/+|\/+$/g, "");
  const results: Array<{ path: string; score: number; tags: string[]; snippets: string[] }> = [];
  for (const [path, note] of snap.notes) {
    if (folder && !(path === folder || path.startsWith(folder + "/"))) continue;
    const tags = opts.tag || qs.length ? noteTags(note.text) : [];
    if (opts.tag && !tagMatches(tags, opts.tag)) continue;
    if (opts.property && !propertyMatches(parseFrontmatter(note.text).data, opts.property.key, opts.property.value)) continue;
    let score = 1;
    const snippets: string[] = [];
    if (qs.length) {
      const hay = note.text.toLowerCase();
      const title = basename(path).toLowerCase();
      score = 0;
      let all = true;
      for (const t of qs) {
        const inTitle = title.includes(t);
        const n = count(hay, t);
        if (!inTitle && n === 0) {
          all = false;
          break;
        }
        score += (inTitle ? 10 : 0) + Math.log2(1 + n) * 2 + (tags.some((x) => x.toLowerCase() === t.replace(/^#/, "")) ? 3 : 0);
        if (n && snippets.length < 2) snippets.push(snippet(note.text, t));
      }
      if (!all) continue;
    }
    results.push({ path, score: Math.round(score * 10) / 10, tags, snippets });
  }
  results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const limit = opts.limit ?? 20;
  return { total: results.length, results: results.slice(0, limit) };
}

export function tagCounts(snap: Snapshot) {
  const counts = new Map<string, { tag: string; notes: number }>();
  for (const note of snap.notes.values()) {
    for (const t of noteTags(note.text)) {
      const k = t.toLowerCase();
      const e = counts.get(k) ?? { tag: t, notes: 0 };
      e.notes++;
      counts.set(k, e);
    }
  }
  return [...counts.values()].sort((a, b) => b.notes - a.notes || a.tag.localeCompare(b.tag));
}
