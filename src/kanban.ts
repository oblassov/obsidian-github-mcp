// Obsidian Kanban plugin boards: parse and edit them line by line, so everything we
// don't touch (settings block, blank lines, nested card lines) stays byte-for-byte.
import { parseFrontmatter, splitFrontmatter, UserError } from "./markdown.js";

export interface Card {
  /** Line index of the "- [ ]" line. */
  start: number;
  /** Exclusive end line index (continuation lines included). */
  end: number;
  checked: boolean;
  /** First line of the card, after the checkbox. */
  title: string;
  /** Full card text, continuation lines included (indentation removed). */
  text: string;
}

export interface Lane {
  title: string;
  headingLine: number;
  /** Line of a "**Complete**" marker, if the lane marks its cards done. */
  completeLine: number | null;
  cards: Card[];
  /** Exclusive end line index of the lane. */
  end: number;
  archive: boolean;
}

export interface Board {
  lines: string[];
  lanes: Lane[];
  /** The Archive section (after "***"), if present. */
  archive: Lane | null;
  /** Line index where the "%% kanban:settings" block starts, or lines.length. */
  settingsLine: number;
}

const CARD_RE = /^- \[([ xX])\] ?(.*)$/;

export function isKanban(text: string): boolean {
  const { data } = parseFrontmatter(text);
  return data["kanban-plugin"] != null;
}

export function parseBoard(text: string): Board {
  if (!isKanban(text)) throw new UserError("This note is not a Kanban board (no `kanban-plugin` frontmatter key).");
  const lines = text.split("\n");
  const { bodyOffset } = splitFrontmatter(text);
  let i = bodyOffset ? text.slice(0, bodyOffset).split("\n").length - 1 : 0;
  let settingsLine = lines.length;
  for (let k = i; k < lines.length; k++) {
    if (/^%%\s*kanban:settings/.test(lines[k]!)) {
      settingsLine = k;
      break;
    }
  }
  const lanes: Lane[] = [];
  let archive: Lane | null = null;
  let current: Lane | null = null;
  let afterRule = false;
  const close = (endLine: number) => {
    if (!current) return;
    current.end = endLine;
    const last = current.cards[current.cards.length - 1];
    if (last) finishCard(lines, last);
    current = null;
  };
  for (; i < settingsLine; i++) {
    const line = lines[i]!;
    if (/^\*\*\*\s*$/.test(line)) {
      close(i);
      afterRule = true;
      continue;
    }
    const h = /^##\s+(.*?)\s*$/.exec(line);
    if (h) {
      close(i);
      current = { title: h[1]!, headingLine: i, completeLine: null, cards: [], end: settingsLine, archive: afterRule };
      if (afterRule) archive = current;
      else lanes.push(current);
      continue;
    }
    if (!current) continue;
    const lane: Lane = current;
    if (/^\*\*Complete\*\*\s*$/.test(line) && lane.cards.length === 0) {
      lane.completeLine = i;
      continue;
    }
    const c = CARD_RE.exec(line);
    if (c) {
      const prev = lane.cards[lane.cards.length - 1];
      if (prev) finishCard(lines, prev);
      lane.cards.push({ start: i, end: i + 1, checked: c[1] !== " ", title: c[2]!, text: c[2]! });
      continue;
    }
    const prev = lane.cards[lane.cards.length - 1];
    if (prev && prev.end === i && (line.trim() === "" || /^[ \t]/.test(line))) {
      prev.end = i + 1;
    }
  }
  close(settingsLine);
  return { lines, lanes, archive, settingsLine };
}

/** Trims trailing blank lines from a card's span and fills in its text. */
function finishCard(lines: string[], card: Card) {
  while (card.end > card.start + 1 && lines[card.end - 1]!.trim() === "") card.end--;
  card.text = cardText(lines, card);
}

function cardText(lines: string[], card: Card): string {
  const first = CARD_RE.exec(lines[card.start]!)?.[2] ?? "";
  const rest = lines.slice(card.start + 1, card.end).map((l) => l.replace(/^(\t| {4}| {2})/, ""));
  return [first, ...rest].join("\n").replace(/\s+$/, "");
}

export function boardSummary(board: Board, includeArchive: boolean) {
  const lane = (l: Lane) => ({
    lane: l.title,
    marks_cards_complete: l.completeLine !== null,
    cards: l.cards.map((c, idx) => ({ index: idx, checked: c.checked, text: c.text })),
  });
  return {
    lanes: board.lanes.map(lane),
    archive: board.archive ? (includeArchive ? lane(board.archive).cards : { count: board.archive.cards.length }) : null,
  };
}

function findLane(board: Board, name: string): Lane {
  const n = name.trim().toLowerCase();
  const all = board.archive ? [...board.lanes, board.archive] : board.lanes;
  const exact = all.filter((l) => l.title.trim().toLowerCase() === n);
  if (exact.length === 1) return exact[0]!;
  // Allow matching without emoji/punctuation, e.g. "Done" for "Done ✅".
  const loose = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").trim();
  const partial = all.filter((l) => loose(l.title) === loose(name) || loose(l.title).startsWith(loose(name) + " "));
  if (partial.length === 1) return partial[0]!;
  throw new UserError(`Lane "${name}" not found${partial.length > 1 ? " (ambiguous)" : ""}. Lanes: ${all.map((l) => l.title).join(" | ")}`);
}

export interface CardRef {
  card?: string;
  lane?: string;
  index?: number;
}

export function findCard(board: Board, ref: CardRef): { lane: Lane; card: Card } {
  const lanes = ref.lane ? [findLane(board, ref.lane)] : board.archive ? [...board.lanes, board.archive] : board.lanes;
  if (ref.index !== undefined) {
    if (!ref.lane) throw new UserError("Give `lane` together with `index`.");
    const lane = lanes[0]!;
    const card = lane.cards[ref.index];
    if (!card) throw new UserError(`Lane "${lane.title}" has ${lane.cards.length} cards; index ${ref.index} is out of range.`);
    return { lane, card };
  }
  if (!ref.card) throw new UserError("Give `card` (its text) or `lane` + `index`.");
  const q = ref.card.trim().toLowerCase();
  const all = lanes.flatMap((lane) => lane.cards.map((card) => ({ lane, card })));
  const exact = all.filter(({ card }) => card.title.trim().toLowerCase() === q || card.text.trim().toLowerCase() === q);
  if (exact.length === 1) return exact[0]!;
  const partial = all.filter(({ card }) => card.text.toLowerCase().includes(q));
  if (exact.length === 0 && partial.length === 1) return partial[0]!;
  const cands = (exact.length ? exact : partial).slice(0, 10);
  if (cands.length === 0) throw new UserError(`No card matches "${ref.card}".`);
  throw new UserError(
    `"${ref.card}" matches ${exact.length || partial.length} cards; be more specific or use lane + index: ` +
      cands.map(({ lane, card }) => `[${lane.title} #${lane.cards.indexOf(card)}] ${card.title}`).join(" | "),
  );
}

function setChecked(line: string, checked: boolean): string {
  return line.replace(/^- \[[ xX]\]/, checked ? "- [x]" : "- [ ]");
}

/** Line index where a card should be inserted into `lane` at `position` (end when undefined). */
function insertionPoint(board: Board, lane: Lane, position?: number): number {
  if (lane.cards.length && position !== undefined && position < lane.cards.length) {
    return lane.cards[Math.max(0, position)]!.start;
  }
  if (lane.cards.length) return lane.cards[lane.cards.length - 1]!.end;
  if (lane.completeLine !== null) return lane.completeLine + 1;
  const after = lane.headingLine + 1;
  return board.lines[after] !== undefined && board.lines[after]!.trim() === "" && after < lane.end ? after + 1 : after;
}

function continuationIndent(board: Board): string {
  for (const lane of board.lanes) {
    for (const c of lane.cards) {
      if (c.end > c.start + 1) {
        const m = /^([ \t]+)\S/.exec(board.lines[c.start + 1]!);
        if (m) return m[1]!;
      }
    }
  }
  return "    ";
}

export function addCard(text: string, laneName: string, cardText: string, position?: number, checked?: boolean): string {
  const board = parseBoard(text);
  const lane = findLane(board, laneName);
  const indent = continuationIndent(board);
  const [first, ...rest] = cardText.replace(/\s+$/, "").split("\n");
  if (!first || !first.trim()) throw new UserError("Card text is empty.");
  const isChecked = checked ?? lane.completeLine !== null;
  const newLines = [`- [${isChecked ? "x" : " "}] ${first}`, ...rest.map((l) => indent + l)];
  const at = insertionPoint(board, lane, position);
  board.lines.splice(at, 0, ...newLines);
  return board.lines.join("\n");
}

export function moveCard(text: string, ref: CardRef, toLaneName: string, position?: number, checked?: boolean): string {
  const board = parseBoard(text);
  const { lane: from, card } = findCard(board, ref);
  const to = toLaneName.trim().toLowerCase() === "archive" && board.archive ? board.archive : findLane(board, toLaneName);
  const block = board.lines.slice(card.start, card.end);
  let isChecked = card.checked;
  if (checked !== undefined) isChecked = checked;
  else if (to.completeLine !== null) isChecked = true;
  else if (from.completeLine !== null && !to.archive) isChecked = false;
  block[0] = setChecked(block[0]!, isChecked);
  // Compute the target position on the board without the card, then insert.
  board.lines.splice(card.start, card.end - card.start);
  const rebuilt = parseBoard(board.lines.join("\n"));
  const target = rebuilt.lanes.find((l) => l.headingLine === adjust(to.headingLine, card)) ??
    (rebuilt.archive && rebuilt.archive.headingLine === adjust(to.headingLine, card) ? rebuilt.archive : undefined);
  if (!target) throw new UserError("Could not locate the target lane after removing the card.");
  const at = insertionPoint(rebuilt, target, position);
  rebuilt.lines.splice(at, 0, ...block);
  return rebuilt.lines.join("\n");
}

function adjust(line: number, removed: Card): number {
  return line > removed.start ? line - (removed.end - removed.start) : line;
}

/** Moves a card into the Archive section, creating it if the board has none. */
export function archiveCard(text: string, ref: CardRef): string {
  let board = parseBoard(text);
  if (!board.archive) {
    const lines = board.lines;
    let at = board.settingsLine;
    while (at > 0 && lines[at - 1]!.trim() === "") at--;
    lines.splice(at, 0, "", "***", "", "## Archive", "", "");
    board = parseBoard(lines.join("\n"));
  }
  return moveCard(board.lines.join("\n"), ref, "archive");
}

export function editCard(text: string, ref: CardRef, change: { newText?: string; checked?: boolean; remove?: boolean }): string {
  const board = parseBoard(text);
  const { card } = findCard(board, ref);
  if (change.remove) {
    board.lines.splice(card.start, card.end - card.start);
    return board.lines.join("\n");
  }
  let block = board.lines.slice(card.start, card.end);
  const isChecked = change.checked ?? card.checked;
  if (change.newText !== undefined) {
    const indent = continuationIndent(board);
    const [first, ...rest] = change.newText.replace(/\s+$/, "").split("\n");
    if (!first || !first.trim()) throw new UserError("Card text is empty.");
    block = [`- [ ] ${first}`, ...rest.map((l) => indent + l)];
  }
  block[0] = setChecked(block[0]!, isChecked);
  board.lines.splice(card.start, card.end - card.start, ...block);
  return board.lines.join("\n");
}
