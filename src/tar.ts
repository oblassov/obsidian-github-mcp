// Streaming reader for gzipped tar archives (GitHub's repository tarballs).
// Keeps only the entries the caller wants, so big attachments are skipped, not buffered.

export interface TarEntry {
  /** Path inside the archive with the top-level "<owner>-<repo>-<sha>/" folder removed. */
  path: string;
  size: number;
  /** Present only for entries that `want` accepted. */
  data?: Uint8Array;
}

class ByteReader {
  private chunks: Uint8Array[] = [];
  private length = 0;
  private done = false;
  constructor(private reader: ReadableStreamDefaultReader<Uint8Array>) {}

  private async fill(n: number): Promise<boolean> {
    while (this.length < n && !this.done) {
      const { value, done } = await this.reader.read();
      if (done) this.done = true;
      else if (value && value.length) {
        this.chunks.push(value);
        this.length += value.length;
      }
    }
    return this.length >= n;
  }

  async read(n: number): Promise<Uint8Array | null> {
    if (!(await this.fill(n))) return null;
    const out = new Uint8Array(n);
    let off = 0;
    while (off < n) {
      const c = this.chunks[0]!;
      const take = Math.min(c.length, n - off);
      out.set(c.subarray(0, take), off);
      off += take;
      if (take === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(take);
    }
    this.length -= n;
    return out;
  }

  async skip(n: number): Promise<void> {
    let left = n;
    while (left > 0) {
      if (!this.chunks.length && !(await this.fill(1))) return;
      const c = this.chunks[0]!;
      const take = Math.min(c.length, left);
      if (take === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(take);
      this.length -= take;
      left -= take;
    }
  }
}

const dec = new TextDecoder();

function str(buf: Uint8Array, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return dec.decode(nul >= 0 ? slice.subarray(0, nul) : slice);
}

function octal(buf: Uint8Array, start: number, len: number): number {
  const s = str(buf, start, len).trim();
  return s ? parseInt(s, 8) : 0;
}

function parsePax(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(dec.decode(data.subarray(i, sp)), 10);
    if (!len) break;
    const record = dec.decode(data.subarray(sp + 1, i + len - 1)); // drop the trailing newline
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += len;
  }
  return out;
}

/** Reads a .tar.gz stream and returns every regular file; `want(path)` decides which bodies to keep. */
export async function readTarGz(
  body: ReadableStream<Uint8Array>,
  want: (path: string) => boolean,
): Promise<TarEntry[]> {
  const stream = body.pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  const r = new ByteReader(stream.getReader());
  const entries: TarEntry[] = [];
  let longName: string | null = null;
  let paxPath: string | null = null;
  for (;;) {
    const header = await r.read(512);
    if (!header) break;
    if (header.every((b) => b === 0)) continue; // end-of-archive padding
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156]!);
    const padded = Math.ceil(size / 512) * 512;
    if (type === "x" || type === "L") {
      const data = (await r.read(padded))!.subarray(0, size);
      if (type === "x") paxPath = parsePax(data).path ?? null;
      else longName = str(data, 0, size);
      continue;
    }
    if (type === "g") {
      await r.skip(padded);
      continue;
    }
    const prefix = str(header, 345, 155);
    let name = paxPath ?? longName ?? (prefix ? `${prefix}/${str(header, 0, 100)}` : str(header, 0, 100));
    paxPath = null;
    longName = null;
    if (type !== "0" && type !== "\0") {
      await r.skip(padded);
      continue;
    }
    const slash = name.indexOf("/");
    name = slash >= 0 ? name.slice(slash + 1) : name;
    if (want(name)) {
      const data = (await r.read(padded))!.subarray(0, size);
      entries.push({ path: name, size, data });
    } else {
      await r.skip(padded);
      entries.push({ path: name, size });
    }
  }
  return entries;
}
