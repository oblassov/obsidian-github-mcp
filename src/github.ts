// Thin GitHub REST client: just the calls the vault needs.
import { UserError } from "./markdown.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class GitHubError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export interface GitHubOptions {
  token: string;
  owner: string;
  repo: string;
  branch?: string;
  apiBase?: string;
  fetch?: FetchLike;
  userAgent?: string;
}

export interface FileAtRef {
  sha: string;
  text: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64decode(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** Git's object id for a blob: sha1("blob <len>\0" + bytes). */
export async function gitBlobSha(bytes: Uint8Array): Promise<string> {
  const head = enc.encode(`blob ${bytes.length}\0`);
  const buf = new Uint8Array(head.length + bytes.length);
  buf.set(head);
  buf.set(bytes, head.length);
  const digest = await crypto.subtle.digest("SHA-1", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class GitHub {
  readonly owner: string;
  readonly repo: string;
  private branchName: string | undefined;
  private readonly api: string;
  private readonly fetchImpl: FetchLike;
  private readonly headers: Record<string, string>;

  constructor(opts: GitHubOptions) {
    this.owner = opts.owner;
    this.repo = opts.repo;
    this.branchName = opts.branch || undefined;
    this.api = (opts.apiBase ?? "https://api.github.com").replace(/\/$/, "");
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.headers = {
      Authorization: `Bearer ${opts.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": opts.userAgent ?? "obsidian-github-mcp",
    };
  }

  private repoUrl(path: string) {
    return `${this.api}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${path}`;
  }

  private async request(path: string, init: RequestInit & { accept?: string } = {}): Promise<Response> {
    const { accept, ...rest } = init;
    const res = await this.fetchImpl(this.repoUrl(path), {
      ...rest,
      headers: { ...this.headers, Accept: accept ?? "application/vnd.github+json", ...(rest.body ? { "Content-Type": "application/json" } : {}) },
    });
    return res;
  }

  private async json<T>(path: string, init: RequestInit & { accept?: string } = {}): Promise<T> {
    const res = await this.request(path, init);
    if (!res.ok) throw await this.error(res);
    return (await res.json()) as T;
  }

  private async error(res: Response): Promise<GitHubError> {
    let detail = "";
    try {
      const body = (await res.json()) as { message?: string };
      detail = body.message ?? "";
    } catch {
      /* not JSON */
    }
    const hint =
      res.status === 401
        ? "The GitHub token is missing, wrong or expired."
        : res.status === 403 || res.status === 429
          ? "GitHub refused the request (rate limit or token lacks Contents permission)."
          : res.status === 404
            ? "Not found (or the token can't see this repository)."
            : "GitHub request failed.";
    return new GitHubError(`${hint}${detail ? ` GitHub says: ${detail}` : ""} (HTTP ${res.status})`, res.status);
  }

  async branch(): Promise<string> {
    if (!this.branchName) {
      const info = await this.json<{ default_branch: string }>("");
      this.branchName = info.default_branch;
    }
    return this.branchName;
  }

  async repoInfo(): Promise<{ private: boolean; default_branch: string; html_url: string }> {
    return this.json("");
  }

  /** Current commit sha of the branch. One small request. */
  async headSha(): Promise<string> {
    const branch = await this.branch();
    const res = await this.request(`/commits/${encodeURIComponent(branch)}`, { accept: "application/vnd.github.sha" });
    if (!res.ok) throw await this.error(res);
    return (await res.text()).trim();
  }

  async commitTree(commitSha: string): Promise<string> {
    const c = await this.json<{ tree: { sha: string } }>(`/git/commits/${commitSha}`);
    return c.tree.sha;
  }

  /** Reads one file at a commit, or null when it doesn't exist there. */
  async fileAt(ref: string, path: string): Promise<FileAtRef | null> {
    const res = await this.request(`/contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw await this.error(res);
    const body = (await res.json()) as { type?: string; sha: string; content?: string; encoding?: string } | unknown[];
    if (Array.isArray(body) || body.type !== "file") throw new UserError(`"${path}" is a folder, not a file.`);
    let bytes: Uint8Array;
    if (body.encoding === "base64" && body.content !== undefined) bytes = b64decode(body.content);
    else {
      // Files over 1 MB come without content; fetch the blob instead.
      const blob = await this.json<{ content: string }>(`/git/blobs/${body.sha}`);
      bytes = b64decode(blob.content);
    }
    return { sha: body.sha, text: dec.decode(bytes) };
  }

  /** Streams the repository at `ref` as a .tar.gz. */
  async tarball(ref: string): Promise<ReadableStream<Uint8Array>> {
    const res = await this.request(`/tarball/${encodeURIComponent(ref)}`, { redirect: "follow" });
    if (!res.ok || !res.body) throw await this.error(res);
    return res.body as ReadableStream<Uint8Array>;
  }

  async recentCommits(limit: number, path?: string) {
    const branch = await this.branch();
    const q = new URLSearchParams({ sha: branch, per_page: String(limit) });
    if (path) q.set("path", path);
    const list = await this.json<Array<{ sha: string; commit: { message: string; author: { name: string; date: string } | null } }>>(`/commits?${q}`);
    return list.map((c) => ({ sha: c.sha, date: c.commit.author?.date ?? null, author: c.commit.author?.name ?? null, message: c.commit.message }));
  }

  /**
   * Creates one commit on top of `parent` that writes/deletes the given files, then moves the branch
   * to it without force. Returns null when the branch moved meanwhile (caller re-reads and retries).
   */
  async commitFiles(
    parent: string,
    changes: Map<string, string | null>,
    message: string,
    author?: { name: string; email: string },
  ): Promise<string | null> {
    const baseTree = await this.commitTree(parent);
    const tree = [...changes].map(([path, content]) =>
      content === null
        ? { path, mode: "100644", type: "blob", sha: null }
        : { path, mode: "100644", type: "blob", content },
    );
    const newTree = await this.json<{ sha: string }>("/git/trees", { method: "POST", body: JSON.stringify({ base_tree: baseTree, tree }) });
    const commit = await this.json<{ sha: string }>("/git/commits", {
      method: "POST",
      body: JSON.stringify({ message, tree: newTree.sha, parents: [parent], ...(author ? { author } : {}) }),
    });
    const branch = await this.branch();
    const res = await this.request(`/git/refs/heads/${encodePath(branch)}`, {
      method: "PATCH",
      body: JSON.stringify({ sha: commit.sha, force: false }),
    });
    if (res.status === 422 || res.status === 409) return null; // not a fast-forward: someone pushed first
    if (!res.ok) throw await this.error(res);
    return commit.sha;
  }
}
