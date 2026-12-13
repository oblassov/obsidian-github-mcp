// End-to-end tests: the bundled Worker, speaking MCP, against an in-memory GitHub. No network, no real token.
import assert from "node:assert/strict";
import { createHandler } from "../dist/index.js";
import { MockGitHub, blobSha } from "./mock-github.mjs";
import { FILES, BOARD } from "./fixtures.mjs";

const SECRET = "test-secret-0123456789-abcdefgh";
const baseEnv = { GITHUB_TOKEN: "test-token", GITHUB_REPO: "alice/vault", MCP_PATH_SECRET: SECRET, TIMEZONE: "UTC" };

let gh = new MockGitHub(FILES);
let env = { ...baseEnv };
const handle = createHandler((url, init) => gh.fetch(url, init));
let rpcId = 0;

async function rpc(path, method, params, headers = {}) {
  return handle(
    new Request(`https://example.workers.dev${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    }),
    env,
  );
}
async function callRaw(name, args = {}) {
  const res = await rpc(`/mcp/${SECRET}`, "tools/call", { name, arguments: args });
  assert.equal(res.status, 200);
  return (await res.json()).result;
}
async function call(name, args = {}) {
  const r = await callRaw(name, args);
  assert.ok(!r.isError, `${name} failed: ${r.content[0].text}`);
  return JSON.parse(r.content[0].text);
}
async function callError(name, args = {}) {
  const r = await callRaw(name, args);
  assert.ok(r.isError, `${name} should have failed but returned ${r.content[0].text}`);
  return r.content[0].text;
}

let passed = 0;
async function test(name, fn) {
  gh = new MockGitHub(FILES);
  env = { ...baseEnv };
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

// ---- transport and auth
await test("health check is open", async () => {
  assert.equal((await handle(new Request("https://x.dev/health"), env)).status, 200);
});
await test("wrong secret looks like 404; bearer header works", async () => {
  assert.equal((await rpc("/mcp/wrong-secret-wrong-secret-xx", "tools/list", {})).status, 404);
  assert.equal((await rpc("/mcp", "tools/list", {})).status, 404);
  assert.equal((await rpc("/mcp", "tools/list", {}, { Authorization: `Bearer ${SECRET}` })).status, 200);
});
await test("short or missing secret keeps the endpoint off", async () => {
  env.MCP_PATH_SECRET = "short";
  assert.equal((await rpc("/mcp/short", "tools/list", {})).status, 503);
});
await test("missing GITHUB_REPO is a clear 503", async () => {
  delete env.GITHUB_REPO;
  const res = await rpc(`/mcp/${SECRET}`, "tools/list", {});
  assert.equal(res.status, 503);
  assert.match(await res.text(), /GITHUB_REPO/);
});
await test("tools/list exposes the 19 tools with annotations", async () => {
  const body = await (await rpc(`/mcp/${SECRET}`, "tools/list", {})).json();
  const names = body.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "append_to_note", "check_setup", "create_note", "edit_note", "get_daily_note", "get_links", "kanban_add_card", "kanban_move_card",
    "kanban_update_card", "list_notes", "list_tags", "move_note", "read_kanban", "read_note", "recent_changes",
    "search_notes", "update_frontmatter", "vault_info", "write_note",
  ].filter((n, i, a) => a.indexOf(n) === i));
  const read = body.result.tools.find((t) => t.name === "read_note");
  assert.equal(read.annotations.readOnlyHint, true);
});

// ---- reading
await test("vault_info summarises the vault and hides .obsidian/.trash", async () => {
  const info = await call("vault_info");
  assert.equal(info.repository, "alice/vault");
  assert.equal(info.commit, gh.head);
  assert.equal(info.notes, 7);
  assert.deepEqual(info.kanban_boards, ["Boards/Projects.md"]);
  assert.deepEqual(info.daily_notes, { folder: "Journal", format: "dddd, MMMM Do, YYYY" });
  assert.ok(info.community_plugins.includes("obsidian-kanban"));
});
await test("list_notes by folder, recursive and with attachments", async () => {
  assert.deepEqual((await call("list_notes", { folder: "Ideas" })).paths, ["Ideas/App ideas.md", "Ideas/Focus.md"]);
  const top = await call("list_notes", { recursive: false });
  assert.deepEqual(top.paths, ["Deep Work.md", "Focus.md"]);
  const all = await call("list_notes", { include_attachments: true });
  assert.ok(all.paths.includes("Attachments/diagram.png"));
  assert.ok(!all.paths.some((p) => p.startsWith(".")));
  assert.ok(all.paths.some((p) => p.endsWith("A note with a long name.md")), "long pax paths are read");
});
await test("read_note by name returns content, frontmatter, tags and the git blob sha", async () => {
  const n = await call("read_note", { note: "Deep Work" });
  assert.equal(n.path, "Deep Work.md");
  assert.equal(n.sha, blobSha(FILES["Deep Work.md"]));
  assert.equal(n.frontmatter.author, "Cal Newport");
  assert.deepEqual(n.tags, ["books", "productivity", "productivity/time"]);
  assert.deepEqual(n.headings, ["# Deep Work", "## Notes"]);
  assert.equal(n.content, FILES["Deep Work.md"]);
});
await test("read_note: unknown note suggests close matches", async () => {
  assert.match(await callError("read_note", { note: "app" }), /Did you mean: Ideas\/App ideas.md/);
});
await test("read_note paging", async () => {
  const n = await call("read_note", { note: "Deep Work.md", max_chars: 100, offset: 10 });
  assert.equal(n.content, FILES["Deep Work.md"].slice(10, 110));
  assert.deepEqual(n.returned_range, [10, 110]);
});
await test("search_notes ranks title matches, needs all words, filters by tag/folder/property", async () => {
  const r = await call("search_notes", { query: "deep work" });
  assert.equal(r.results[0].path, "Deep Work.md");
  assert.equal((await call("search_notes", { query: "deep zebra" })).total, 0);
  assert.deepEqual((await call("search_notes", { tag: "ideas" })).results.map((x) => x.path).sort(), ["Ideas/App ideas.md", "Ideas/Focus.md"]);
  assert.deepEqual((await call("search_notes", { tag: "productivity" })).results.map((x) => x.path), ["Deep Work.md"]);
  assert.deepEqual((await call("search_notes", { property: "status", property_value: "draft" })).results.map((x) => x.path), ["Ideas/App ideas.md"]);
  assert.deepEqual((await call("search_notes", { query: "focus", folder: "Ideas" })).results.map((x) => x.path), ["Ideas/Focus.md"]);
  assert.ok((await call("search_notes", { query: '"focused success"' })).results[0].snippets[0].includes("focused success"));
});
await test("list_tags ignores code blocks and counts notes", async () => {
  const { tags } = await call("list_tags");
  const t = Object.fromEntries(tags.map((x) => [x.tag, x.notes]));
  assert.equal(t.ideas, 2);
  assert.equal(t["not-a-tag"], undefined);
  assert.equal(t.musings, 1);
});
await test("get_links resolves like Obsidian and finds backlinks", async () => {
  const l = await call("get_links", { note: "Focus.md" });
  const byTarget = Object.fromEntries(l.outgoing.map((o) => [o.target, o.resolved]));
  assert.equal(byTarget["Deep Work"], "Deep Work.md");
  assert.equal(byTarget["diagram.png"], "Attachments/diagram.png");
  assert.equal(byTarget["Missing note"], null);
  assert.deepEqual(l.unresolved, ["Missing note"]);
  const dw = await call("get_links", { note: "Deep Work" });
  assert.equal(dw.outgoing.find((o) => o.target === "Focus").resolved, "Focus.md", "same-folder note wins over Ideas/Focus.md");
  assert.ok(!dw.outgoing.some((o) => o.target === "Not a link"), "links in code blocks are ignored");
  assert.deepEqual(dw.backlinks.map((b) => b.from).sort(), ["Boards/Projects.md", "Focus.md", "Ideas/App ideas.md"]);
});
await test("read_kanban parses lanes, multi-line cards, Complete lanes and the archive", async () => {
  const b = await call("read_kanban", { board: "Projects" });
  assert.deepEqual(b.lanes.map((l) => l.lane), ["Reading list", "Backlog 📋", "In Progress ⌛", "Done ✅"]);
  assert.equal(b.lanes[0].cards.length, 3);
  assert.equal(b.lanes[1].cards[0].text, "**Plan the garden**\n- buy seeds\n- draw a map");
  assert.equal(b.lanes[3].marks_cards_complete, true);
  assert.deepEqual(b.archive, { count: 1 });
  assert.match(await callError("read_kanban", { board: "Deep Work" }), /not a Kanban board/);
});
await test("get_daily_note formats the file name from the Daily Notes settings", async () => {
  const d = await call("get_daily_note", { date: "2025-03-07" });
  assert.equal(d.path, "Journal/Friday, March 7th, 2025.md");
  assert.equal(d.exists, true);
  const other = await call("get_daily_note", { date: "2026-01-02" });
  assert.equal(other.path, "Journal/Friday, January 2nd, 2026.md");
  assert.equal(other.exists, false);
});
await test("recent_changes lists commits, optionally for one note", async () => {
  gh.pushExternal({ "Focus.md": "changed" }, "vault backup: 1 files");
  const all = await call("recent_changes", {});
  assert.equal(all.commits[0].message, "vault backup: 1 files");
  const one = await call("recent_changes", { note: "Deep Work.md" });
  assert.equal(one.commits.length, 1);
});
await test("snapshots are cached per commit (one tarball for many reads)", async () => {
  await call("list_tags");
  await call("search_notes", { query: "focus" });
  assert.equal(gh.requests.filter((r) => r.path.includes("/tarball/")).length, 1);
  gh.pushExternal({ "New.md": "fresh #new" });
  const { tags } = await call("list_tags");
  assert.ok(tags.some((t) => t.tag === "new"), "a new commit means a new snapshot");
});
await test("the token is sent only as an Authorization header", async () => {
  await call("vault_info");
  assert.ok(gh.requests.every((r) => r.auth === "Bearer test-token" && !r.path.includes("test-token")));
});

await test("check_setup explains what to fix for a new user", async () => {
  let r = await call("check_setup");
  const by = (name) => r.checks.find((c) => c.check === name);
  assert.equal(r.ready, true);
  assert.equal(by("GitHub access").status, "ok");
  assert.equal(by("Vault folder").status, "ok");
  assert.equal(by("Repository is private").status, "ok");
  assert.equal(by("Workspace files ignored").status, "warn", "workspace.json is committed in the fixture");
  gh.pushExternal({ ".obsidian/plugins/obsidian-git/data.json": JSON.stringify({ autoSaveInterval: 0, autoPullInterval: 0 }) });
  r = await call("check_setup");
  assert.equal(by("Automatic commit and sync").status, "warn");
  assert.match(by("Automatic pull").fix, /Auto pull interval/);
  assert.equal(by("Pull on startup").status, "warn");
  gh.pushExternal({ ".obsidian/plugins/obsidian-git/data.json": JSON.stringify({ autoSaveInterval: 10, autoPullInterval: 5, autoPullOnBoot: true }) });
  r = await call("check_setup");
  assert.equal(by("Automatic commit and sync").status, "ok");
  assert.equal(by("Automatic pull").status, "ok");
  assert.equal(by("Pull on startup"), undefined);
});
await test("check_setup finds a vault in a subfolder and a public repo", async () => {
  gh = new MockGitHub({ "README.md": "repo readme", "notes/.obsidian/app.json": "{}", "notes/Hello.md": "hi" });
  gh.isPublic = true;
  const r = await call("check_setup");
  assert.equal(r.ready, false);
  const v = r.checks.find((c) => c.check === "Vault folder");
  assert.equal(v.status, "fail");
  assert.match(v.fix, /VAULT_PATH to "notes"/);
  assert.equal(r.checks.find((c) => c.check === "Repository is private").status, "warn");
  env.VAULT_PATH = "notes";
  const r2 = await call("check_setup");
  assert.equal(r2.checks.find((c) => c.check === "Vault folder").status, "ok");
  assert.deepEqual((await call("list_notes")).paths, ["Hello.md"]);
});
await test("check_setup with a bad token fails clearly", async () => {
  env.GITHUB_TOKEN = "wrong";
  const r = await call("check_setup");
  assert.equal(r.ready, false);
  assert.match(r.checks[0].detail, /token/);
});

// ---- writing
await test("create_note commits one file with a clear message and refuses to overwrite", async () => {
  const before = gh.head;
  const r = await call("create_note", { path: "Ideas/New idea.md", content: "# New\n" });
  assert.equal(r.committed, true);
  assert.equal(gh.files().get("Ideas/New idea.md"), "# New\n");
  assert.equal(gh.commits.get(gh.head).message, "vault: create Ideas/New idea.md");
  assert.equal(gh.commits.get(gh.head).parents[0], before);
  assert.match(await callError("create_note", { path: "Ideas/New idea.md", content: "x" }), /already exists/);
});
await test("writes to hidden folders, non-Markdown files or ../ paths are refused", async () => {
  assert.match(await callError("create_note", { path: ".obsidian/app.md", content: "x" }), /hidden/);
  assert.match(await callError("create_note", { path: "../x.md", content: "x" }), /not a valid/);
  assert.match(await callError("create_note", { path: "data.json", content: "x" }), /Only Markdown/);
});
await test("write_note needs the current sha and refuses a stale one", async () => {
  const n = await call("read_note", { note: "Focus" });
  gh.pushExternal({ "Focus.md": "edited on the phone\n" });
  const msg = await callError("write_note", { note: "Focus.md", content: "mine", expected_sha: n.sha });
  assert.match(msg, /changed since you read it/);
  assert.equal(gh.files().get("Focus.md"), "edited on the phone\n", "the newer version is untouched");
  const fresh = await call("read_note", { note: "Focus.md" });
  assert.equal((await call("write_note", { note: "Focus.md", content: "mine", expected_sha: fresh.sha })).committed, true);
  assert.equal(gh.files().get("Focus.md"), "mine");
});
await test("append_to_note at the end and under a heading", async () => {
  const p = "Journal/Friday, March 7th, 2025.md";
  await call("append_to_note", { note: p, text: "- [ ] call mum", under_heading: "Tasks" });
  await call("append_to_note", { note: p, text: "- had coffee", under_heading: "Log" });
  await call("append_to_note", { note: p, text: "Night thoughts." });
  assert.equal(gh.files().get(p), "## Log\n- woke up\n- had coffee\n\n## Tasks\n- [ ] water plants\n- [ ] call mum\nNight thoughts.\n");
  assert.match(await callError("append_to_note", { note: p, text: "x", under_heading: "Nope" }), /Heading "Nope" not found/);
});
await test("append_to_note can create today's daily note", async () => {
  const d = await call("get_daily_note", { date: "2025-03-08" });
  await call("append_to_note", { note: d.path, text: "First line", create_if_missing: true });
  assert.equal(gh.files().get("Journal/Saturday, March 8th, 2025.md"), "First line\n");
  assert.match(await callError("append_to_note", { note: "Journal/Nope.md", text: "x" }), /not found/);
});
await test("a push that lands between our read and our commit is merged onto, not overwritten", async () => {
  gh.beforeRefUpdate = async () => gh.pushExternal({ "Deep Work.md": FILES["Deep Work.md"] + "phone edit\n" });
  const r = await call("append_to_note", { note: "Deep Work", text: "server edit" });
  assert.equal(r.committed, true);
  const text = gh.files().get("Deep Work.md");
  assert.ok(text.includes("phone edit") && text.endsWith("server edit\n"), "both edits survive");
});
await test("a racing push to a different file is kept, and ours is rebased on top", async () => {
  gh.beforeRefUpdate = async () => gh.pushExternal({ "Focus.md": "from obsidian git" });
  await call("edit_note", { note: "Ideas/App ideas.md", old_text: "status: draft", new_text: "status: active" });
  assert.equal(gh.files().get("Focus.md"), "from obsidian git");
  assert.match(gh.files().get("Ideas/App ideas.md"), /status: active/);
});
await test("edit_note requires a unique match unless replace_all", async () => {
  gh.pushExternal({ "Twice.md": "a b a" });
  assert.match(await callError("edit_note", { note: "Twice.md", old_text: "a", new_text: "c" }), /appears 2 times/);
  assert.match(await callError("edit_note", { note: "Twice.md", old_text: "zzz", new_text: "c" }), /not found/);
  const r = await call("edit_note", { note: "Twice.md", old_text: "a", new_text: "c", replace_all: true });
  assert.equal(r.replacements, 2);
  assert.equal(gh.files().get("Twice.md"), "c b c");
});
await test("edit_note with a stale expected_sha writes nothing", async () => {
  const n = await call("read_note", { note: "Deep Work" });
  gh.pushExternal({ "Deep Work.md": FILES["Deep Work.md"].replace("Rules", "RULES") });
  const head = gh.head;
  assert.match(await callError("edit_note", { note: "Deep Work", old_text: "Schedule", new_text: "Plan", expected_sha: n.sha }), /changed since/);
  assert.equal(gh.head, head);
});
await test("update_frontmatter sets/removes keys and tags, keeping other YAML as written", async () => {
  const r = await call("update_frontmatter", { note: "Deep Work", set: { rating: 5 }, remove: ["author"], add_tags: ["#to-reread", "books"], remove_tags: ["productivity"] });
  assert.deepEqual(r.frontmatter, { tags: ["books", "to-reread"], rating: 5 });
  assert.match(gh.files().get("Deep Work.md"), /^---\ntags:\n  - books\n  - to-reread\nrating: 5\n---\n# Deep Work/);
  await call("update_frontmatter", { note: "Focus", set: { status: "seed" } });
  assert.match(gh.files().get("Focus.md"), /^---\nstatus: seed\n---\nFocus is a skill/);
  // Board frontmatter keeps its blank lines and the date stays a plain string.
  await call("update_frontmatter", { note: "Projects", set: { reviewed: "2025-03-07" } });
  assert.match(gh.files().get("Boards/Projects.md"), /^---\ncreated: 2025-03-07T09:30\n\nkanban-plugin: board\nreviewed: "?2025-03-07"?\n/);
});
await test("move_note renames and rewrites wiki and Markdown links in one commit", async () => {
  const commitsBefore = gh.commits.size;
  const r = await call("move_note", { note: "Deep Work", to: "Books/Deep Work (Newport).md" });
  assert.equal(gh.commits.size, commitsBefore + 1, "exactly one commit");
  assert.deepEqual(r.notes_with_updated_links.sort(), ["Boards/Projects.md", "Focus.md", "Ideas/App ideas.md"]);
  const f = gh.files();
  assert.equal(f.get("Deep Work.md"), undefined);
  assert.ok(f.get("Books/Deep Work (Newport).md").startsWith("---\ntags:"));
  assert.match(f.get("Focus.md"), /\[\[Deep Work \(Newport\)#Notes\]\]/);
  assert.match(f.get("Boards/Projects.md"), /\[\[Deep Work \(Newport\)\]\]/);
  assert.match(f.get("Ideas/App ideas.md"), /\[deep work\]\(\.\.\/Books\/Deep%20Work%20\(Newport\)\.md\)/);
  assert.match(gh.commits.get(gh.head).message, /^vault: move Deep Work.md -> Books\/Deep Work \(Newport\).md \(links updated in 3 notes\)$/);
});

// ---- Kanban
const board = () => gh.files().get("Boards/Projects.md");
await test("kanban_add_card adds to the bottom, top, an empty lane and a Complete lane", async () => {
  await call("kanban_add_card", { board: "Projects", lane: "Reading list", text: "Foundation" });
  await call("kanban_add_card", { board: "Projects", lane: "reading list", text: "Hyperion", position: 0 });
  await call("kanban_add_card", { board: "Projects", lane: "In Progress", text: "Write README" });
  await call("kanban_add_card", { board: "Projects", lane: "Done", text: "Ship it" });
  const b = await call("read_kanban", { board: "Boards/Projects.md" });
  assert.deepEqual(b.lanes[0].cards.map((c) => c.text), ["Hyperion", "Dune [notes](https://example.com/dune)", "Solaris", "Neuromancer", "Foundation"]);
  assert.deepEqual(b.lanes[2].cards.map((c) => c.text), ["Write README"]);
  assert.deepEqual(b.lanes[3].cards.map((c) => [c.text, c.checked]), [["Ship it", true]]);
  assert.ok(board().endsWith(BOARD.slice(BOARD.indexOf("***"))), "archive and settings block untouched");
  assert.match(gh.commits.get(gh.head).message, /^vault: kanban: add "Ship it" to Done in Boards\/Projects.md$/);
});
await test("kanban_move_card moves multi-line cards and checks them in Complete lanes", async () => {
  await call("kanban_move_card", { board: "Projects", card: "plan the garden", to_lane: "Done" });
  let b = await call("read_kanban", { board: "Projects" });
  assert.deepEqual(b.lanes[3].cards, [{ index: 0, checked: true, text: "**Plan the garden**\n- buy seeds\n- draw a map" }]);
  assert.match(board(), /\*\*Complete\*\*\n- \[x\] \*\*Plan the garden\*\*\n\t- buy seeds\n\t- draw a map\n/);
  await call("kanban_move_card", { board: "Projects", from_lane: "Done", index: 0, to_lane: "Backlog", position: 0 });
  b = await call("read_kanban", { board: "Projects" });
  assert.equal(b.lanes[1].cards[0].checked, false, "unchecked again when leaving a Complete lane");
  assert.equal(b.lanes[3].cards.length, 0);
});
await test("kanban card matching: ambiguous and missing cards are explained", async () => {
  assert.match(await callError("kanban_move_card", { board: "Projects", card: "e", to_lane: "Done" }), /matches \d+ cards/);
  assert.match(await callError("kanban_move_card", { board: "Projects", card: "nope", to_lane: "Done" }), /No card matches/);
  assert.match(await callError("kanban_move_card", { board: "Projects", card: "Solaris", to_lane: "Nowhere" }), /Lane "Nowhere" not found/);
});
await test("moving a card within the same lane reorders it", async () => {
  await call("kanban_move_card", { board: "Projects", card: "Neuromancer", to_lane: "Reading list", position: 0 });
  const b = await call("read_kanban", { board: "Projects" });
  assert.deepEqual(b.lanes[0].cards.map((c) => c.text.split(" ")[0]), ["Neuromancer", "Dune", "Solaris"]);
});
await test("kanban_update_card edits, checks, archives and deletes", async () => {
  await call("kanban_update_card", { board: "Projects", card: "Neuromancer", new_text: "Neuromancer (1984)", checked: true });
  let b = await call("read_kanban", { board: "Projects", include_archive: true });
  assert.deepEqual(b.lanes[0].cards[2], { index: 2, checked: true, text: "Neuromancer (1984)" });
  await call("kanban_update_card", { board: "Projects", card: "Neuromancer (1984)", archive: true });
  b = await call("read_kanban", { board: "Projects", include_archive: true });
  assert.deepEqual(b.archive.map((c) => c.text), ["Old card", "Neuromancer (1984)"]);
  await call("kanban_update_card", { board: "Projects", card: "Solaris", delete: true });
  b = await call("read_kanban", { board: "Projects" });
  assert.deepEqual(b.lanes[0].cards.map((c) => c.text.split(" ")[0]), ["Dune"]);
  assert.ok(board().includes("%% kanban:settings"));
});
await test("kanban index writes can be pinned to the board version you read", async () => {
  const b = await call("read_kanban", { board: "Projects" });
  gh.pushExternal({ "Boards/Projects.md": board().replace("- [ ] Dune", "- [ ] Inserted on phone\n- [ ] Dune") });
  assert.match(await callError("kanban_move_card", { board: "Projects", from_lane: "Reading list", index: 0, to_lane: "Done", expected_sha: b.sha }), /changed since/);
});
await test("a board edited on another device meanwhile still gets the move, without losing that edit", async () => {
  gh.beforeRefUpdate = async () => gh.pushExternal({ "Boards/Projects.md": board().replace("## Reading list\n\n", "## Reading list\n\n- [ ] Added on phone\n") });
  await call("kanban_move_card", { board: "Projects", card: "Neuromancer", to_lane: "Done" });
  const b = await call("read_kanban", { board: "Projects" });
  assert.ok(b.lanes[0].cards.some((c) => c.text === "Added on phone"));
  assert.ok(b.lanes[3].cards.some((c) => c.text === "Neuromancer"));
});
await test("an untouched board round-trips byte for byte through a no-op edit", async () => {
  const r = await call("kanban_update_card", { board: "Projects", card: "Solaris", checked: true });
  assert.equal(r.committed, false);
  assert.equal(board(), BOARD);
});

// ---- read-only mode
await test("READ_ONLY disables every write", async () => {
  env.READ_ONLY = "true";
  const head = gh.head;
  assert.match(await callError("create_note", { path: "x.md", content: "x" }), /read-only/);
  assert.match(await callError("kanban_add_card", { board: "Projects", lane: "Done", text: "x" }), /read-only/);
  assert.equal(gh.head, head);
  assert.equal((await call("vault_info")).read_only, true);
});
await test("a bad token gives a clear message", async () => {
  env.GITHUB_TOKEN = "wrong";
  assert.match(await callError("vault_info"), /token is missing, wrong or expired/);
});

console.log(`\n${passed} tests passed`);
