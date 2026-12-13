// An in-memory GitHub: just enough of the REST API for the vault server, with real git blob shas
// and fast-forward-only branch updates, so conflict handling can be tested.
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

const blobSha = (text) => {
  const buf = Buffer.from(text, "utf8");
  return createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest("hex");
};
const randomSha = (seed) => createHash("sha1").update(String(seed) + Math.random()).digest("hex");

function tarGz(files, top) {
  const blocks = [];
  const header = (name, size, type) => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0, "utf8");
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(size.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(type, 156);
    h.write("ustar\0", 257);
    h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return h;
  };
  const pad = (buf) => Buffer.concat([buf, Buffer.alloc((512 - (buf.length % 512)) % 512)]);
  const pax = (key, value) => {
    const body = ` ${key}=${value}\n`;
    let len = body.length + 2;
    while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
    return Buffer.from(`${len}${body}`);
  };
  // Global header like GitHub's (comment = commit sha).
  const g = pax("comment", "0".repeat(40));
  blocks.push(header("pax_global_header", g.length, "g"), pad(g));
  blocks.push(header(`${top}/`, 0, "5"));
  for (const [path, content] of files) {
    const full = `${top}/${path}`;
    const data = Buffer.from(content, "utf8");
    if (Buffer.byteLength(full) > 100) {
      const x = pax("path", full);
      blocks.push(header("PaxHeader", x.length, "x"), pad(x));
    }
    blocks.push(header(full, data.length, "0"), pad(data));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

export class MockGitHub {
  constructor(files, { owner = "alice", repo = "vault", branch = "main" } = {}) {
    this.owner = owner;
    this.repo = repo;
    this.branchName = branch;
    this.trees = new Map();
    this.commits = new Map();
    this.requests = [];
    this.beforeRefUpdate = null; // async hook to simulate a push racing us
    const tree = this.addTree(new Map(Object.entries(files)));
    const sha = randomSha("root");
    this.commits.set(sha, { tree, parents: [], message: "initial" });
    this.head = sha;
  }

  addTree(map) {
    const sha = randomSha("tree");
    this.trees.set(sha, map);
    return sha;
  }

  files(commit = this.head) {
    return this.trees.get(this.commits.get(commit).tree);
  }

  /** Simulates another device (e.g. Obsidian Git) pushing a commit. */
  pushExternal(changes, message = "vault backup") {
    const next = new Map(this.files());
    for (const [p, c] of Object.entries(changes)) c === null ? next.delete(p) : next.set(p, c);
    const sha = randomSha("ext");
    this.commits.set(sha, { tree: this.addTree(next), parents: [this.head], message });
    this.head = sha;
    return sha;
  }

  get fetch() {
    return async (url, init = {}) => {
      const u = new URL(url);
      const method = init.method ?? "GET";
      const auth = init.headers?.Authorization;
      this.requests.push({ method, path: u.pathname + u.search, auth });
      const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      if (auth !== "Bearer test-token") return json({ message: "Bad credentials" }, 401);
      const base = `/repos/${this.owner}/${this.repo}`;
      if (!u.pathname.startsWith(base)) return json({ message: "Not Found" }, 404);
      const rest = decodeURIComponent(u.pathname.slice(base.length));
      const body = init.body ? JSON.parse(init.body) : null;

      if (rest === "" && method === "GET") return json({ default_branch: this.branchName, private: !this.isPublic, html_url: `https://github.com/${this.owner}/${this.repo}` });
      if (rest === `/commits/${this.branchName}`) return new Response(this.head, { status: 200 });
      if (rest === "/commits") {
        const out = [];
        let c = this.head;
        const path = u.searchParams.get("path");
        while (c && out.length < Number(u.searchParams.get("per_page") ?? 30)) {
          const commit = this.commits.get(c);
          const parent = commit.parents[0];
          const changed = !path || !parent || this.files(c).get(path) !== this.files(parent).get(path);
          if (changed) out.push({ sha: c, commit: { message: commit.message, author: { name: "Alice", date: "2026-12-13T10:00:00Z" } } });
          c = parent;
        }
        return json(out);
      }
      let m;
      if ((m = /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest))) {
        const c = this.commits.get(m[1]);
        return c ? json({ sha: m[1], tree: { sha: c.tree } }) : json({ message: "Not Found" }, 404);
      }
      if ((m = /^\/contents\/(.+)$/.exec(rest))) {
        const ref = u.searchParams.get("ref") ?? this.head;
        const files = this.files(ref);
        const text = files.get(m[1]);
        if (text === undefined) {
          if ([...files.keys()].some((k) => k.startsWith(m[1] + "/"))) return json([]);
          return json({ message: "Not Found" }, 404);
        }
        return json({ type: "file", path: m[1], sha: blobSha(text), encoding: "base64", content: Buffer.from(text).toString("base64") });
      }
      if ((m = /^\/tarball\/([0-9a-f]{40})$/.exec(rest))) {
        return new Response(tarGz(this.files(m[1]), `${this.owner}-${this.repo}-${m[1].slice(0, 7)}`), { status: 200 });
      }
      if (rest === "/git/trees" && method === "POST") {
        const next = new Map(this.trees.get(body.base_tree));
        for (const e of body.tree) e.sha === null ? next.delete(e.path) : next.set(e.path, e.content);
        return json({ sha: this.addTree(next) }, 201);
      }
      if (rest === "/git/commits" && method === "POST") {
        const sha = randomSha("commit");
        this.commits.set(sha, { tree: body.tree, parents: body.parents, message: body.message });
        return json({ sha }, 201);
      }
      if (rest === `/git/refs/heads/${this.branchName}` && method === "PATCH") {
        if (this.beforeRefUpdate) {
          const hook = this.beforeRefUpdate;
          this.beforeRefUpdate = null;
          await hook();
        }
        const c = this.commits.get(body.sha);
        if (!c) return json({ message: "Object does not exist" }, 422);
        if (body.force !== false || c.parents[0] !== this.head) return json({ message: "Update is not a fast forward" }, 422);
        this.head = body.sha;
        return json({ object: { sha: body.sha } });
      }
      return json({ message: `Mock has no route for ${method} ${rest}` }, 500);
    };
  }
}

export { blobSha };
