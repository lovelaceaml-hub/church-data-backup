/**
 * Snapshot writers for the Mac data job: tar, sqlite and git (plan D3), each
 * streamed straight into openssl so no plaintext snapshot touches the disk,
 * plus the check that decrypts every new file before it counts as done.
 *
 * File names (plan D4, Lane 0 finding 6). A snapshot is never written under a
 * name that already exists: the stamp carries the UTC second.
 *
 *   mac-<YYYYMMDDTHHMMSSZ>-<set>[.m<YYYY-MM>].<ext>.enc
 *   ext: tar | tar.gz | sqlite.gz | git.json.gz        (the data)
 *        manifest.json                                 (what is inside)
 *        index.json                                    (mirror sets, Section 4)
 *
 * Why the tar stream is written here rather than by /usr/bin/tar (a planned
 * deviation, Lane 0 finding 5): bsdtar 3.5.3 silently archives a file that
 * shrinks mid-read zero-padded, and one that grows cut short, with exit 0 and
 * no message. Writing the POSIX pax stream ourselves lets every file be
 * stat-checked around its read, and a file that changed is read again and
 * appended as a later entry for the same path (tar extraction keeps the last
 * one), up to three times. bsdtar still reads every archive back in
 * checkSnapshot and extracts it in restore.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

import { decryptStream, encryptStreamTo, encryptTo } from "./lib.mjs";
import { snapshotSqliteFile, inspectSqliteFile } from "./sqlite.mjs";
import { hasSecretContent, hasWorkMarker, isSecretName, oldProjectPathspec } from "./mac-walk.mjs";

// ------------------------------------------------------------------- names

const NAME_PATTERN = /^mac-(\d{8}T\d{6}Z)-([a-z0-9]+(?:-[a-z0-9]+)*)(?:\.m(\d{4}-\d{2}))?\.(tar|tar\.gz|sqlite\.gz|git\.json\.gz|manifest\.json|index\.json)\.enc$/;
export const DATA_EXTS = new Set(["tar", "tar.gz", "sqlite.gz", "git.json.gz"]);

export function snapshotStamp(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
}

export function stampToDate(stamp) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(stamp);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : null;
}

export function snapshotName({ stamp, set, partition = null, ext }) {
  return `mac-${stamp}-${set}${partition ? `.m${partition}` : ""}.${ext}.enc`;
}

/** Parse a name this job writes; anything else (church files, strangers) returns null. */
export function parseSnapshotName(name) {
  const m = NAME_PATTERN.exec(name);
  if (!m) return null;
  return { stamp: m[1], date: stampToDate(m[1]), set: m[2], partition: m[3] ?? null, ext: m[4], data: DATA_EXTS.has(m[4]) };
}

/** The one place the retention group of a name is decided (set + partition). */
export function snapshotGroupKey(name) {
  const parsed = parseSnapshotName(name);
  return parsed ? `${parsed.set}${parsed.partition ? `.m${parsed.partition}` : ""}` : null;
}

export function manifestNameFor(dataName) {
  const parsed = parseSnapshotName(dataName);
  return snapshotName({ stamp: parsed.stamp, set: parsed.set, partition: parsed.partition, ext: "manifest.json" });
}

function refuseExisting(file) {
  if (fs.existsSync(file) || fs.existsSync(`${file}.tmp`)) {
    throw Object.assign(new Error("a snapshot with this name already exists"), { code: "SNAPSHOT_EXISTS" });
  }
}

function writeManifest(outDir, dataName, manifest, pass) {
  const file = path.join(outDir, manifestNameFor(dataName));
  refuseExisting(file);
  encryptTo(file, Buffer.from(JSON.stringify(manifest), "utf8"), pass);
  return file;
}

// --------------------------------------------------------- process helper

/**
 * Run a command as a killable child, collecting stdout as a Buffer (with a
 * byte cap, Lane 0 finding 17) and stderr as text. The child gets its own
 * process group, so a deadline or abort kills everything it started (git's
 * helpers, lockf's command), and the promise settles only after it has exited.
 */
export function runCapture(command, args, { input, cwd, env, timeoutMs = 10 * 60 * 1000, signal, maxBytes = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: env ?? process.env, detached: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const chunks = [];
    let bytes = 0;
    let stderr = "";
    let settled = false;
    let killedWith = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn(value);
    };
    const kill = (code, message) => {
      if (killedWith) return;
      killedWith = Object.assign(new Error(message), { code });
      killGroup(child);
    };
    const timer = setTimeout(() => kill("TIMEOUT", `${path.basename(command)} timed out`), timeoutMs);
    const onAbort = () => kill("ABORT_ERR", `${path.basename(command)} aborted`);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) kill("OUTPUT_TOO_LARGE", `${path.basename(command)} output over ${maxBytes} bytes`);
      else chunks.push(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { if (stderr.length < 4000) stderr += chunk; });
    child.on("error", (error) => finish(reject, error));
    child.on("close", (code) => {
      if (killedWith) finish(reject, killedWith);
      else finish(resolve, { code, stdout: Buffer.concat(chunks), stderr });
    });
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

/** Kill a child started with `detached: true` together with its whole process group. */
export function killGroup(child) {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

// ------------------------------------------------------------- tar writer

const BLOCK = 512;
const ZERO_BLOCK = Buffer.alloc(BLOCK);

function octal(value, length) {
  const text = Math.max(0, Math.floor(value)).toString(8);
  if (text.length > length - 1) return null;
  return `${text.padStart(length - 1, "0")}\0`;
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) length = String(length).length + Buffer.byteLength(body);
  return `${length}${body}`;
}

function ustarHeader({ name, mode, size, mtime, type, linkname = "" }) {
  const header = Buffer.alloc(BLOCK);
  const put = (text, offset, length) => {
    const bytes = Buffer.from(text, "utf8");
    bytes.copy(header, offset, 0, Math.min(bytes.length, length));
  };
  put(name, 0, 100);
  put(octal(mode & 0o7777, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12) ?? octal(0, 12), 124, 12);
  put(octal(mtime, 12), 136, 12);
  put("        ", 148, 8);
  put(type, 156, 1);
  put(linkname, 157, 100);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8);
  return header;
}

function asciiSafe(text) {
  return /^[\x20-\x7e]*$/.test(text);
}

/** Header block(s) for one entry: a pax extended header when the name, link or size needs it. */
export function tarHeader({ name, mode, size, mtimeMs, type, linkname = "" }) {
  const records = [];
  if (!asciiSafe(name) || Buffer.byteLength(name) > 100) records.push(paxRecord("path", name));
  if (linkname && (!asciiSafe(linkname) || Buffer.byteLength(linkname) > 100)) records.push(paxRecord("linkpath", linkname));
  if (octal(size, 12) === null) records.push(paxRecord("size", String(size)));
  records.push(paxRecord("mtime", (mtimeMs / 1000).toFixed(3)));
  const mtime = Math.floor(mtimeMs / 1000);
  const blocks = [];
  if (records.length) {
    const data = Buffer.from(records.join(""), "utf8");
    const shortName = `PaxHeader/${Buffer.from(name).subarray(-80).toString("latin1").replace(/[^\x20-\x7e]/g, "_")}`;
    blocks.push(ustarHeader({ name: shortName, mode: 0o644, size: data.length, mtime, type: "x" }));
    blocks.push(data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK));
  }
  const fallbackName = asciiSafe(name) && Buffer.byteLength(name) <= 100 ? name : Buffer.from(name).subarray(0, 100).toString("latin1").replace(/[^\x20-\x7e]/g, "_");
  const fallbackLink = asciiSafe(linkname) && Buffer.byteLength(linkname) <= 100 ? linkname : "";
  blocks.push(ustarHeader({ name: fallbackName, mode, size: octal(size, 12) === null ? 0 : size, mtime, type, linkname: fallbackLink }));
  return Buffer.concat(blocks);
}

function sameStat(a, b) {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino;
}

const READ_CHUNK = 1024 * 1024;
const MAX_REREADS = 3;

/**
 * Opens without following a symlink and checks the opened file is the one
 * just stat-checked (same device and inode, still a regular file), so a
 * file swapped for a link between the check and the read can never put
 * bytes from elsewhere into the archive (Section 3 review). Returns null when
 * the file is gone or swapped; nothing has been written for it yet.
 */
export async function openNoFollow(readFrom, declared) {
  let handle;
  try {
    handle = await fs.promises.open(readFrom, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (["ENOENT", "ELOOP", "EMLINK"].includes(error.code)) return null;
    throw error;
  }
  const opened = await handle.stat();
  if (!opened.isFile() || opened.ino !== declared.ino || opened.dev !== declared.dev) {
    await handle.close();
    return null;
  }
  return handle;
}

function ancestorsReal(home, rel) {
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    try {
      if (!fs.lstatSync(path.join(home, ...parts.slice(0, i))).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * The tar stream for a list of entries. `stats` is filled in as the stream is
 * consumed: vanished (gone before it could be read), changedDuringRead (stat
 * differed around the read at least once), unstable (still changing after
 * MAX_REREADS fresh reads), entries (final [rel, size, mtimeMs, type]) and
 * tarEntries (every entry written, re-reads included).
 *
 * `sources` maps a rel path to a different file to read from (the sqlite
 * temp snapshot of a live database inside a tar set).
 */
export function tarStream(items, { home, sources = new Map(), signal, stats }) {
  Object.assign(stats, { vanished: [], changedDuringRead: [], unstable: [], torn: [], entries: new Map(), tarEntries: 0 });

  async function* emitFile(rel, declared, handle) {
    yield tarHeader({ name: rel, mode: declared.mode, size: declared.size, mtimeMs: declared.mtimeMs, type: "0" });
    stats.tarEntries += 1;
    let written = 0;
    try {
      while (written < declared.size) {
        if (signal?.aborted) throw Object.assign(new Error("snapshot aborted"), { code: "ABORT_ERR" });
        const want = Math.min(READ_CHUNK, declared.size - written);
        const buffer = Buffer.allocUnsafe(want);
        const { bytesRead } = await handle.read(buffer, 0, want, written);
        if (bytesRead === 0) break; // shrank under us: pad below, flagged by the re-stat
        written += bytesRead;
        yield buffer.subarray(0, bytesRead);
      }
    } finally {
      await handle.close();
    }
    if (written < declared.size) {
      let remaining = declared.size - written;
      while (remaining > 0) {
        const pad = Math.min(READ_CHUNK, remaining);
        yield Buffer.alloc(pad);
        remaining -= pad;
      }
    }
    const tail = declared.size % BLOCK;
    if (tail) yield Buffer.alloc(BLOCK - tail);
  }

  async function* emit(rel, retries) {
    const abs = sources.get(rel) ?? path.join(home, rel);
    let before;
    try {
      before = fs.lstatSync(abs);
    } catch (error) {
      if (error.code === "ENOENT") {
        // Gone before a re-read: the earlier copy in the archive may be torn.
        if (retries > 0) stats.torn.push(rel);
        else stats.vanished.push(rel);
        return { stable: true };
      }
      throw error;
    }
    const mtimeMs = sources.has(rel) ? (items.find((item) => item.rel === rel)?.mtimeMs ?? before.mtimeMs) : before.mtimeMs;
    if (before.isSymbolicLink()) {
      const linkname = fs.readlinkSync(abs);
      yield tarHeader({ name: rel, mode: before.mode, size: 0, mtimeMs, type: "2", linkname });
      stats.tarEntries += 1;
      stats.entries.set(rel, [rel, 0, mtimeMs, "symlink"]);
      return { stable: true };
    }
    if (before.isDirectory()) {
      yield tarHeader({ name: `${rel}/`, mode: before.mode, size: 0, mtimeMs, type: "5" });
      stats.tarEntries += 1;
      stats.entries.set(rel, [rel, 0, mtimeMs, "dir"]);
      return { stable: true };
    }
    if (!before.isFile()) return { stable: true };
    // Every folder between HOME and the file must still be a real folder: a
    // parent swapped for a symlink after the walk could otherwise lead the
    // read outside the set (Section 3 review).
    const handle = sources.has(rel) || ancestorsReal(home, rel) ? await openNoFollow(abs, before) : null;
    if (!handle) {
      // Gone or swapped before its read. If an earlier read of it is already
      // in the archive, that copy may be torn: it is never counted as backed up.
      if (retries > 0) stats.torn.push(rel);
      else stats.vanished.push(rel);
      return { stable: true };
    }
    yield* emitFile(rel, { ...before, mtimeMs, mode: before.mode }, handle);
    stats.entries.set(rel, [rel, before.size, mtimeMs, "file"]);
    let after;
    try {
      after = fs.lstatSync(abs);
    } catch {
      after = null;
    }
    const stable = Boolean(after) && sameStat(before, after);
    if (!stable && retries === 0) stats.changedDuringRead.push(rel);
    return { stable };
  }

  async function* generate() {
    let pending = [];
    for (const item of items) {
      const { stable } = yield* emit(item.rel, 0);
      if (!stable) pending.push(item);
    }
    for (let round = 1; round <= MAX_REREADS && pending.length; round += 1) {
      const next = [];
      for (const item of pending) {
        const { stable } = yield* emit(item.rel, round);
        if (!stable) next.push(item);
      }
      pending = next;
    }
    stats.unstable = pending.map((item) => item.rel);
    yield ZERO_BLOCK;
    yield ZERO_BLOCK;
  }

  return Readable.from(generate(), { objectMode: false });
}

// ------------------------------------------------------------ tar snapshot

/**
 * Write one tar snapshot (or one month partition of one) plus its manifest.
 * Returns { file, manifestFile, manifest, ok, degraded, problems }.
 * A shrunk or changing file is never counted as backed up: if it is still
 * changing after three fresh reads it is listed as unstable and the result is
 * degraded (Section 5 turns three degraded nights for the same file red).
 */
export async function writeTarSnapshot(set, walk, { home, outDir, stamp, pass, signal, partition = null, files = walk.files, sqliteTimeoutMs } = {}) {
  const ext = set.compress ? "tar.gz" : "tar";
  const name = snapshotName({ stamp, set: set.name, partition, ext });
  const file = path.join(outDir, name);
  refuseExisting(file);

  const sources = new Map();
  const cleanups = [];
  const sqlite = [];
  const problems = [];
  try {
    const dbs = partition ? (walk.partitions?.[partition]?.sqliteDbs ?? []) : (walk.sqliteDbs ?? []);
    const items = [...files];
    for (const rel of dbs) {
      const abs = path.join(home, rel);
      const snap = await snapshotSqliteFile(abs, { timeoutMs: sqliteTimeoutMs, signal });
      cleanups.push(snap.cleanup);
      sources.set(rel, snap.tmpPath);
      sqlite.push({ rel, integrityOk: snap.integrityOk, tables: snap.tables, rows: snap.rows });
      if (!snap.integrityOk) problems.push("sqlite integrity check failed");
      items.push({ rel, mtimeMs: fs.statSync(abs).mtimeMs, type: "file" });
    }
    items.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

    const stats = {};
    const result = await encryptStreamTo(file, tarStream(items, { home, sources, signal, stats }), pass, { signal, gzip: set.compress });
    const manifest = {
      kind: "mac-tar",
      version: 1,
      set: set.name,
      partition,
      takenAt: new Date().toISOString(),
      entries: [...stats.entries.values()],
      tarEntries: stats.tarEntries,
      compressed: Boolean(set.compress),
      plaintextSha256: result.plaintextSha256,
      plaintextBytes: result.plaintextBytes,
      vanished: stats.vanished,
      changedDuringRead: stats.changedDuringRead,
      unstable: stats.unstable,
      torn: stats.torn,
      heldBack: walk.heldBack?.length ?? 0,
      sqlite,
    };
    const manifestFile = writeManifest(outDir, name, manifest, pass);
    // A torn file (changed, then gone before its re-read) may sit in the
    // archive as a padded or partial copy: the snapshot is not ok.
    if (stats.torn.length) problems.push(`${stats.torn.length} file(s) torn during the read`);
    return {
      file,
      manifestFile,
      manifest,
      ok: problems.length === 0,
      degraded: stats.unstable.length > 0 || stats.torn.length > 0,
      problems,
      encryptedBytes: result.encryptedBytes,
    };
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
}

// --------------------------------------------------------- sqlite snapshot

export async function writeSqliteSnapshot(set, { home, outDir, stamp, pass, signal, timeoutMs } = {}) {
  const name = snapshotName({ stamp, set: set.name, ext: "sqlite.gz" });
  const file = path.join(outDir, name);
  refuseExisting(file);
  const lock = set.sqlite.lock ? { file: path.join(home, set.sqlite.lock), waitSeconds: 600 } : undefined;
  const snap = await snapshotSqliteFile(path.join(home, set.sqlite.db), { lock, timeoutMs, signal });
  try {
    const result = await encryptStreamTo(file, fs.createReadStream(snap.tmpPath), pass, { signal, gzip: true });
    const manifest = {
      kind: "mac-sqlite",
      version: 1,
      set: set.name,
      takenAt: new Date().toISOString(),
      integrityOk: snap.integrityOk,
      tables: snap.tables,
      rows: snap.rows,
      plaintextSha256: result.plaintextSha256,
      plaintextBytes: result.plaintextBytes,
    };
    const manifestFile = writeManifest(outDir, name, manifest, pass);
    // Saved even when the integrity check fails (it may be the only copy), but
    // the set is reported as failed so the alarm fires, as the church job does.
    return {
      file,
      manifestFile,
      manifest,
      ok: snap.integrityOk,
      degraded: false,
      problems: snap.integrityOk ? [] : ["sqlite integrity check failed"],
      encryptedBytes: result.encryptedBytes,
    };
  } finally {
    snap.cleanup();
  }
}

// ------------------------------------------------------------ git snapshot

const GIT = "git";
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
const BUNDLE_CAP = 192 * 1024 * 1024;
const PATCH_CAP = 128 * 1024 * 1024;
const UNTRACKED_FILE_CAP = 50 * 1024 * 1024;
const GIT_DOC_CAP = 512 * 1024 * 1024;

async function git(repo, args, options = {}) {
  const result = await runCapture(GIT, ["--no-optional-locks", "-C", repo, ...args], { env: GIT_ENV, timeoutMs: 5 * 60 * 1000, ...options });
  return result;
}

async function gitText(repo, args, options) {
  const result = await git(repo, args, options);
  if (result.code !== 0) throw Object.assign(new Error(`git ${args[0]} failed: ${result.stderr.trim().slice(0, 160)}`), { code: "GIT_FAILED" });
  return result.stdout.toString("utf8");
}

function parseWorktrees(text) {
  const worktrees = [];
  let current = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice(9), head: null, branch: null, detached: false, bare: false };
      worktrees.push(current);
    } else if (!current) {
      continue;
    } else if (line.startsWith("HEAD ")) current.head = line.slice(5);
    else if (line.startsWith("branch ")) current.branch = line.slice(7);
    else if (line === "detached") current.detached = true;
    else if (line === "bare") current.bare = true;
  }
  return worktrees;
}

/** HOME-relative when the path is inside HOME (git reports resolved paths), else absolute. */
function homeRel(home, abs) {
  let realHome = home;
  try {
    realHome = fs.realpathSync(home);
  } catch {
    realHome = home;
  }
  for (const base of [realHome, home]) {
    const rel = path.relative(base, abs);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
  }
  return abs;
}

function fromHome(home, rel) {
  return path.isAbsolute(rel) ? rel : path.join(home, rel);
}

function bundlePrerequisites(bundle) {
  const end = bundle.indexOf("\n\n");
  const header = bundle.subarray(0, end > 0 ? end : Math.min(bundle.length, 65536)).toString("utf8");
  return header.split("\n").filter((line) => line.startsWith("-")).map((line) => line.slice(1, 41));
}

/** Local refs worth keeping: every branch, every tag, and the stash. */
async function positiveRefs(repo) {
  const refs = ["--branches", "--tags"];
  const stash = await git(repo, ["rev-parse", "--verify", "--quiet", "refs/stash"]).catch(() => ({ code: 1 }));
  if (stash.code === 0) refs.push("refs/stash");
  return refs;
}

/** Commits among `shas` that exist in this repository (others cannot be negated). */
async function localCommits(repo, shas) {
  const found = [];
  for (const sha of shas ?? []) {
    const exists = await git(repo, ["cat-file", "-e", `${sha}^{commit}`]).catch(() => ({ code: 1 }));
    if (exists.code === 0) found.push(sha);
  }
  return found;
}

/**
 * A bundle of `positive`. With `base` (the tips recorded by this set's last
 * anchor snapshot) it holds only what is new since that anchor, and every
 * commit it builds on is inside the anchor's own bundle, so a restore never
 * depends on GitHub keeping a commit (Section 3 review). Without `base` it
 * holds the full history: that is the anchor.
 */
async function createBundle(repoOrWorktree, positive, { base = null } = {}) {
  const negatives = base ? (await localCommits(repoOrWorktree, base)).map((sha) => `^${sha}`) : [];
  const result = await git(repoOrWorktree, ["bundle", "create", "-", ...positive, ...negatives], { maxBytes: BUNDLE_CAP });
  if (result.code !== 0) {
    if (/empty bundle/i.test(result.stderr)) return null;
    throw Object.assign(new Error(`git bundle failed: ${result.stderr.trim().slice(0, 160)}`), { code: "GIT_BUNDLE_FAILED" });
  }
  return result.stdout;
}

/** The commits a later incremental bundle builds on: every local ref tip plus detached HEADs. */
async function currentTips(repo, worktrees) {
  const out = await gitText(repo, ["for-each-ref", "--format=%(objectname)", "refs/heads", "refs/tags", "refs/stash"]);
  const tips = new Set(out.split("\n").filter((sha) => /^[0-9a-f]{40}$/.test(sha)));
  for (const wt of worktrees) if (wt.detached && /^[0-9a-f]{40}$/.test(wt.head ?? "")) tips.add(wt.head);
  return [...tips].sort();
}

async function captureUntracked(worktree, home, problems) {
  const out = await gitText(worktree, ["ls-files", "-z", "--others", "--exclude-standard", ...oldProjectPathspec(home, worktree)], { maxBytes: 64 * 1024 * 1024 });
  const files = [];
  let skippedLarge = 0;
  let heldBack = 0;
  for (const rel of out.split("\0").filter(Boolean)) {
    const abs = path.join(worktree, rel);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (isSecretName(path.basename(rel)) || rel.split("/").some((part) => [".ssh", ".plaud", ".supabase", ".mcp-auth", ".image-studio"].includes(part))) {
      heldBack += 1;
      continue;
    }
    if (stat.isSymbolicLink()) {
      files.push({ rel, mode: stat.mode, link: fs.readlinkSync(abs) });
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size > UNTRACKED_FILE_CAP) {
      skippedLarge += 1;
      continue;
    }
    let data;
    try {
      data = fs.readFileSync(abs);
    } catch (error) {
      problems.push(`untracked file unreadable (${error.code})`);
      continue;
    }
    if (data.length <= 1024 * 1024 && !data.subarray(0, 8192).includes(0) && hasSecretContent(data)) {
      heldBack += 1;
      continue;
    }
    files.push({ rel, mode: stat.mode, base64: data.toString("base64") });
  }
  return { files, skippedLarge, heldBack };
}

/**
 * One repository: its refs and remote URLs (so a restore after losing the Mac
 * can start from GitHub, Lane 0 finding 11), a bundle of commits not on any
 * remote branch or remote tag, and for every worktree the uncommitted patch,
 * the untracked files, and a bundle of a detached HEAD's unpushed commits
 * (Lane 0 finding 16). Every git call uses --no-optional-locks; nothing is
 * written into any repository.
 */
async function captureRepo(home, repoRel, problems, { base = null } = {}) {
  const repo = path.join(home, repoRel);
  const remotes = (await gitText(repo, ["remote"])).split("\n").filter(Boolean);
  const remoteUrls = {};
  for (const remote of remotes) remoteUrls[remote] = (await gitText(repo, ["remote", "get-url", remote])).trim();
  const refs = (await gitText(repo, ["for-each-ref", "--format=%(objectname) %(refname)"])).split("\n").filter(Boolean);
  const positive = await positiveRefs(repo);
  const fullHistory = !base;
  const bundle = await createBundle(repo, positive, { base });
  const prerequisites = bundle ? bundlePrerequisites(bundle) : [];

  const worktrees = [];
  for (const wt of parseWorktrees(await gitText(repo, ["worktree", "list", "--porcelain"]))) {
    if (wt.bare || !fs.existsSync(wt.path)) continue;
    const entry = { rel: homeRel(home, wt.path), head: wt.head, branch: wt.branch, detached: wt.detached, patch: "", untracked: [] };
    if (wt.head && /^[0-9a-f]{40}$/.test(wt.head)) {
      const diff = await git(wt.path, ["diff", "--binary", "HEAD", ...oldProjectPathspec(home, wt.path)], { maxBytes: PATCH_CAP });
      if (diff.code !== 0) problems.push(`git diff failed in one worktree`);
      else entry.patch = diff.stdout.toString("utf8");
      if (wt.detached) {
        const detachedBundle = await createBundle(wt.path, ["HEAD"], { base });
        if (detachedBundle) entry.detachedBundleBase64 = detachedBundle.toString("base64");
      }
    }
    const untracked = await captureUntracked(wt.path, home, problems);
    entry.untracked = untracked.files;
    entry.untrackedSkippedLarge = untracked.skippedLarge;
    entry.untrackedHeldBack = untracked.heldBack;
    worktrees.push(entry);
  }
  return {
    rel: repoRel,
    remotes: remoteUrls,
    refs,
    bundleBase64: bundle ? bundle.toString("base64") : null,
    prerequisites,
    fullHistory,
    tips: await currentTips(repo, worktrees),
    positive,
    worktrees,
  };
}

/** Split `git diff` / `git log -p` output into per-file sections. */
function diffSections(text) {
  const sections = [];
  const pattern = /^diff --git a\/(.+?) b\//gm;
  let last = 0;
  let lastFile = null;
  let match;
  while ((match = pattern.exec(text))) {
    sections.push({ file: lastFile, text: text.slice(last, match.index) });
    last = match.index;
    lastFile = match[1];
  }
  sections.push({ file: lastFile, text: text.slice(last) });
  return sections.filter((section) => section.text.length > 0);
}

const SCAN_LIMIT = 1024 * 1024;
const SECRET_SEGMENTS = new Set([".ssh", ".plaud", ".supabase", ".mcp-auth", ".image-studio"]);

/**
 * Every piece of content a repo capture carries, tagged with the
 * repo-relative file it belongs to where known:
 *   - uncommitted patches (split per file) and, read from disk, the full
 *     current content of every changed file (a binary patch is base85, so the
 *     patch alone would hide a key inside a binary file);
 *   - untracked file names and contents;
 *   - every unpushed commit's message and the FULL content of every file it
 *     adds or changes (the bundle carries whole blobs, not diff lines).
 * Content over 1 MiB is not scanned (the D9 rule); `unscanned` counts it.
 * `buffer: null` means a part could not be read, which callers count as a
 * hit. A commit that touches the old OptimuMedicine project stops the
 * capture: Anthony asked that it never be read (it has no history in any
 * captured repo today, verified 2026-10-02).
 */
async function repoContent(home, captured) {
  const parts = [];
  let unscanned = 0;
  const repo = path.join(home, captured.rel);
  const oldProject = oldProjectPathspec(home, repo).at(-1)?.replace(":(exclude,literal)", "") ?? null;
  const touchesOldProject = (file) => oldProject && (file === oldProject || file.startsWith(`${oldProject}/`));
  const pushText = (file, text) => parts.push({ file, buffer: Buffer.from(text, "utf8") });

  for (const wt of captured.worktrees) {
    for (const section of diffSections(wt.patch)) {
      pushText(section.file, section.text);
      if (section.file) parts.push({ file: section.file, buffer: Buffer.from(section.file, "utf8"), pathOnly: true });
    }
    const wtPath = fromHome(home, wt.rel);
    const changed = await git(wtPath, ["diff", "--name-only", "-z", "HEAD", ...oldProjectPathspec(home, wtPath)]).catch(() => null);
    if (changed && changed.code === 0) {
      for (const file of changed.stdout.toString("utf8").split("\0").filter(Boolean)) {
        // The name itself, straight from git's NUL-separated list (a quoted
        // path in the textual patch cannot hide it).
        parts.push({ file, buffer: Buffer.from(file, "utf8"), pathOnly: true });
        try {
          const stat = fs.lstatSync(path.join(wtPath, file));
          if (!stat.isFile()) continue;
          if (stat.size > SCAN_LIMIT) unscanned += 1;
          else parts.push({ file, buffer: fs.readFileSync(path.join(wtPath, file)) });
        } catch {
          // deleted in the worktree: nothing to scan
        }
      }
    } else {
      parts.push({ file: null, buffer: null });
    }
    for (const file of wt.untracked) {
      if (file.base64 && file.base64.length < 1.5 * SCAN_LIMIT) parts.push({ file: file.rel, buffer: Buffer.from(file.base64, "base64") });
      else if (file.base64) unscanned += 1;
      pushText(file.rel, file.rel);
    }
  }

  const ranges = [];
  if (captured.bundleBase64) ranges.push({ cwd: repo, positive: captured.positive });
  for (const wt of captured.worktrees) {
    if (wt.detachedBundleBase64) ranges.push({ cwd: fromHome(home, wt.rel), positive: ["HEAD"] });
  }
  for (const range of ranges) {
    // Content not on any remote branch is what is new here; a full-history
    // fallback bundle also carries history that GitHub already holds.
    const rangeArgs = [...range.positive, "--not", "--remotes"];
    const messages = await git(range.cwd, ["log", "--format=%B", ...rangeArgs], { maxBytes: 64 * 1024 * 1024 }).catch(() => null);
    if (messages?.code === 0) pushText(null, messages.stdout.toString("utf8"));
    else parts.push({ file: null, buffer: null });

    const raw = await git(range.cwd, ["log", "--format=", "--raw", "--no-abbrev", "--no-renames", "-z", ...rangeArgs], { maxBytes: 256 * 1024 * 1024 }).catch(() => null);
    if (!raw || raw.code !== 0) {
      parts.push({ file: null, buffer: null });
      continue;
    }
    // -z raw records: ":<modes> <old> <new> <status>\0<path>\0"
    const fields = raw.stdout.toString("utf8").split("\0");
    const blobs = new Map();
    for (let i = 0; i < fields.length - 1; i += 1) {
      const meta = fields[i].replace(/^\n+/, "");
      if (!meta.startsWith(":")) continue;
      const [, , , newSha, status] = meta.slice(1).split(" ");
      const file = fields[i + 1];
      i += 1;
      if (touchesOldProject(file)) {
        throw Object.assign(new Error("an unpushed commit touches the old OptimuMedicine project"), { code: "OLD_PROJECT_IN_HISTORY" });
      }
      if (status === "D" || !/^[0-9a-f]{40}$/.test(newSha) || /^0+$/.test(newSha)) continue;
      // The path itself: a secret file name, or a name that identifies work.
      parts.push({ file, buffer: Buffer.from(file, "utf8"), pathOnly: true });
      blobs.set(newSha, file);
    }
    for (const [sha, file] of blobs) {
      const size = await git(range.cwd, ["cat-file", "-s", sha]).catch(() => null);
      if (!size || size.code !== 0) {
        parts.push({ file, buffer: null });
        continue;
      }
      if (Number(size.stdout.toString().trim()) > SCAN_LIMIT) {
        unscanned += 1;
        continue;
      }
      const blob = await git(range.cwd, ["cat-file", "blob", sha], { maxBytes: SCAN_LIMIT + 1 }).catch(() => null);
      parts.push({ file, buffer: blob?.code === 0 ? blob.stdout : null });
    }
  }
  return { parts, unscanned };
}

/**
 * Counts-only safety check of one set's git capture: key-shaped content in
 * any of it (every destination: secrets never join a set), and OptimuMedicine
 * markers (personal sets only). Content that could not be read counts as a
 * hit.
 *
 * `set.allowKeyShapesIn` lists "<repo>:<file>:<shape>" entries reviewed as
 * public by design (a Firebase web config's API key ships in the app's own
 * pages). Only that one shape is skipped, only in that one file; every other
 * key shape is still checked there.
 */
async function classifyCapture(home, set, captured) {
  const ignoreFor = new Map();
  for (const entry of set.allowKeyShapesIn ?? []) {
    const [repo, file, shape] = entry.split(":");
    if (repo !== captured.rel || !file || !shape) continue;
    ignoreFor.set(file, [...(ignoreFor.get(file) ?? []), shape]);
  }
  let secrets = 0;
  let markers = 0;
  const { parts, unscanned } = await repoContent(home, captured);
  for (const part of parts) {
    if (part.buffer === null) {
      secrets += 1;
      markers += 1;
      continue;
    }
    if (part.pathOnly) {
      if (isSecretName(path.basename(part.file)) || part.file.split("/").some((segment) => SECRET_SEGMENTS.has(segment))) secrets += 1;
      if (hasWorkMarker(part.file)) markers += 1;
      continue;
    }
    if (hasSecretContent(part.buffer, { ignore: ignoreFor.get(part.file) ?? [] })) secrets += 1;
    if (!part.buffer.subarray(0, 8192).includes(0) && hasWorkMarker(part.buffer.toString("utf8"))) markers += 1;
  }
  return { secrets, markers: set.destination === "personal" ? markers : 0, unscanned };
}

/**
 * What a git set would capture, without writing anything (the dry run):
 * repositories found and missing, and the counts from classifyCapture.
 */
export async function inspectGitSet(set, { home }) {
  const problems = [];
  const result = { repos: 0, missing: 0, secrets: 0, markers: 0, unscanned: 0, bundleBytes: 0, problems };
  for (const repoRel of set.git.repos) {
    if (!fs.existsSync(path.join(home, repoRel, ".git"))) {
      result.missing += 1;
      continue;
    }
    const captured = await captureRepo(home, repoRel, problems);
    result.repos += 1;
    result.bundleBytes += captured.bundleBase64 ? Math.floor((captured.bundleBase64.length * 3) / 4) : 0;
    const counts = await classifyCapture(home, set, captured);
    result.secrets += counts.secrets;
    result.markers += counts.markers;
    result.unscanned += counts.unscanned;
  }
  return result;
}

/**
 * `anchor` is this set's last anchor ({ tips: { repoRel: [sha] } }); without
 * one, or for a repo the anchor does not cover, the capture carries full
 * history and this snapshot becomes the new anchor (manifest `anchor: true`).
 */
export async function writeGitSnapshot(set, { home, outDir, stamp, pass, signal, anchor = null } = {}) {
  const name = snapshotName({ stamp, set: set.name, ext: "git.json.gz" });
  const file = path.join(outDir, name);
  refuseExisting(file);
  const problems = [];
  const repos = [];
  let size = 0;
  for (const repoRel of set.git.repos) {
    if (signal?.aborted) throw Object.assign(new Error("snapshot aborted"), { code: "ABORT_ERR" });
    if (!fs.existsSync(path.join(home, repoRel, ".git"))) {
      problems.push("a repository is missing");
      continue;
    }
    const base = anchor?.tips?.[repoRel] ?? null;
    const captured = await captureRepo(home, repoRel, problems, { base });
    const counts = await classifyCapture(home, set, captured);
    if (counts.secrets) throw Object.assign(new Error("key-shaped text in a git capture; nothing written"), { code: "SECRET_IN_GIT" });
    if (counts.markers) throw Object.assign(new Error("work material found in a personal git set; nothing written"), { code: "WORK_MARKER" });
    const json = JSON.stringify(captured);
    size += json.length;
    if (size > GIT_DOC_CAP) throw Object.assign(new Error("git snapshot over 512 MB"), { code: "GIT_TOO_LARGE" });
    repos.push(json);
  }

  const head = JSON.stringify({ kind: "mac-git", version: 1, set: set.name, takenAt: new Date().toISOString() }).slice(0, -1);
  async function* documentChunks() {
    yield Buffer.from(`${head},"repos":[`);
    for (let i = 0; i < repos.length; i += 1) yield Buffer.from(i ? `,${repos[i]}` : repos[i]);
    yield Buffer.from("]}");
  }
  const result = await encryptStreamTo(file, Readable.from(documentChunks()), pass, { signal, gzip: true });
  const summary = repos.map((json) => {
    const repo = JSON.parse(json);
    return {
      rel: repo.rel,
      refs: repo.refs.length,
      bundleBytes: repo.bundleBase64 ? Math.floor((repo.bundleBase64.length * 3) / 4) : 0,
      fullHistory: repo.fullHistory,
      worktrees: repo.worktrees.length,
      detachedBundles: repo.worktrees.filter((wt) => wt.detachedBundleBase64).length,
      untracked: repo.worktrees.reduce((sum, wt) => sum + wt.untracked.length, 0),
    };
  });
  const parsedRepos = repos.map((json) => JSON.parse(json));
  // An anchor: every repo carries full history. Its tips are what later
  // incremental bundles build on.
  const isAnchor = parsedRepos.length > 0 && parsedRepos.every((repo) => repo.fullHistory);
  const manifest = {
    kind: "mac-git",
    version: 1,
    set: set.name,
    takenAt: new Date().toISOString(),
    anchor: isAnchor,
    anchorName: isAnchor ? name : (anchor?.name ?? null),
    tips: Object.fromEntries(parsedRepos.map((repo) => [repo.rel, repo.tips])),
    repos: summary,
    plaintextSha256: result.plaintextSha256,
    plaintextBytes: result.plaintextBytes,
  };
  const manifestFile = writeManifest(outDir, name, manifest, pass);
  return { file, manifestFile, manifest, ok: problems.length === 0, degraded: false, problems, encryptedBytes: result.encryptedBytes };
}

/**
 * A git set's fingerprint: refs, worktrees, and the status and file stats of
 * every changed or untracked path. Read-only (--no-optional-locks).
 */
export async function gitFingerprint(set, { home }) {
  const hash = createHash("sha256")
    .update(JSON.stringify({ name: set.name, repos: set.git.repos, destination: set.destination, sensitivity: set.sensitivity }))
    .update("\0");
  for (const repoRel of set.git.repos) {
    const repo = path.join(home, repoRel);
    if (!fs.existsSync(path.join(repo, ".git"))) {
      hash.update(`missing ${repoRel}\n`);
      continue;
    }
    hash.update(await gitText(repo, ["for-each-ref", "--format=%(objectname) %(refname)"]));
    for (const wt of parseWorktrees(await gitText(repo, ["worktree", "list", "--porcelain"]))) {
      if (wt.bare || !fs.existsSync(wt.path)) continue;
      hash.update(`${wt.path}\0${wt.head}\0${wt.branch}\n`);
      const status = await gitText(wt.path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", ...oldProjectPathspec(home, wt.path)], { maxBytes: 64 * 1024 * 1024 });
      hash.update(status);
      for (const field of status.split("\0")) {
        const rel = field.length > 3 ? field.slice(3) : "";
        if (!rel) continue;
        try {
          const stat = fs.lstatSync(path.join(wt.path, rel));
          hash.update(`${rel}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}\n`);
        } catch {
          hash.update(`${rel}\0gone\n`);
        }
      }
    }
  }
  return hash.digest("hex");
}

// ---------------------------------------------------------------- checking

function parseOctal(field) {
  const text = field.toString("latin1").replace(/\0.*$/s, "").trim();
  return text ? parseInt(text, 8) : 0;
}

function parsePax(buffer) {
  const records = {};
  let offset = 0;
  while (offset < buffer.length) {
    const space = buffer.indexOf(0x20, offset);
    if (space < 0) break;
    const length = parseInt(buffer.subarray(offset, space).toString("latin1"), 10);
    if (!length) break;
    const record = buffer.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    records[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return records;
}

/**
 * A pass-through stream that reads POSIX ustar/pax headers as the archive
 * flows by: `stats.entries` counts logical entries (pax extended headers are
 * not entries), and any entry whose path is a key of `capture` is written to
 * the mapped file.
 */
export function tarReader({ capture = new Map() } = {}) {
  const stats = { entries: 0 };
  let buffered = Buffer.alloc(0);
  let state = { mode: "header" };
  let pax = null;
  const take = (n) => {
    const out = buffered.subarray(0, n);
    buffered = buffered.subarray(n);
    return out;
  };
  const transform = new Transform({
    transform(chunk, _encoding, callback) {
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
      try {
        for (;;) {
          if (state.mode === "header") {
            if (buffered.length < BLOCK) break;
            const header = take(BLOCK);
            if (header.every((byte) => byte === 0)) continue;
            const type = String.fromCharCode(header[156] || 0x30);
            let size = parseOctal(header.subarray(124, 136));
            const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
            const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
            if (type === "x" || type === "g") {
              state = { mode: "pax", remaining: size, padding: (BLOCK - (size % BLOCK)) % BLOCK, data: [], global: type === "g" };
              continue;
            }
            const fullName = pax?.path ?? (prefix ? `${prefix}/${name}` : name);
            if (pax?.size !== undefined) size = Number(pax.size);
            pax = null;
            stats.entries += 1;
            const target = capture.get(fullName.replace(/\/$/, ""));
            const fd = target && type === "0" ? fs.openSync(target, "w", 0o600) : null;
            state = { mode: "data", remaining: size, padding: (BLOCK - (size % BLOCK)) % BLOCK, fd };
          } else if (state.mode === "pax") {
            if (state.remaining > 0) {
              if (!buffered.length) break;
              const piece = take(Math.min(state.remaining, buffered.length));
              state.data.push(piece);
              state.remaining -= piece.length;
              continue;
            }
            if (buffered.length < state.padding) break;
            take(state.padding);
            if (!state.global) pax = parsePax(Buffer.concat(state.data));
            state = { mode: "header" };
          } else {
            if (state.remaining > 0) {
              if (!buffered.length) break;
              const piece = take(Math.min(state.remaining, buffered.length));
              if (state.fd !== null) fs.writeSync(state.fd, piece);
              state.remaining -= piece.length;
              continue;
            }
            if (buffered.length < state.padding) break;
            take(state.padding);
            if (state.fd !== null) fs.closeSync(state.fd);
            state = { mode: "header" };
          }
        }
        callback(null, chunk);
      } catch (error) {
        callback(error);
      }
    },
  });
  transform.stats = stats;
  return transform;
}

async function decryptManifest(manifestPath, pass) {
  const { stream, done } = decryptStream(manifestPath, pass);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  await done;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export { decryptManifest };

/**
 * Prove a new snapshot before it counts (plan D7): decrypt as a stream,
 * gunzip when needed, compare the plaintext SHA-256 with the manifest, and
 * read the content back with an independent tool: bsdtar lists the tar
 * entries, sqlite3 checks integrity and counts, git lists each bundle's heads.
 * Returns { ok, reason }. Never throws for a bad file; a bad file is !ok.
 */
export async function checkSnapshot(encPath, manifestPath, pass, { signal, timeoutMs = 30 * 60 * 1000 } = {}) {
  let manifest;
  try {
    manifest = await decryptManifest(manifestPath, pass);
  } catch {
    return { ok: false, reason: "manifest unreadable" };
  }
  const parsed = parseSnapshotName(path.basename(encPath));
  const gz = parsed ? parsed.ext.endsWith(".gz") : false;
  const { stream, done, kill } = decryptStream(encPath, pass);
  const hash = createHash("sha256");
  let bytes = 0;
  const tap = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  const stages = [stream];
  if (gz) stages.push(zlib.createGunzip());
  stages.push(tap);

  try {
    if (manifest.kind === "mac-tar") {
      // Two independent readers of the same stream: bsdtar must accept the
      // whole archive, and our own header reader counts entries (a name with a
      // newline cannot miscount) and pulls out each embedded database into the
      // private temp folder for an integrity and row-count check.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mac-check-"));
      fs.chmodSync(dir, 0o700);
      const embedded = new Map((manifest.sqlite ?? []).map((item, index) => [item.rel, path.join(dir, `db-${index}.db`)]));
      const reader = tarReader({ capture: embedded });
      const tar = spawn("/usr/bin/tar", ["-t", "-f", "-"], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
      const tarExit = new Promise((resolve) => tar.on("close", resolve));
      const deadline = setTimeout(() => killGroup(tar), timeoutMs);
      try {
        tar.stdin.on("error", () => {});
        await pipeline([...stages, reader, tar.stdin], signal ? { signal } : {});
        await done;
        const code = await tarExit;
        if (code !== 0) return { ok: false, reason: "tar could not read the archive" };
        if (reader.stats.entries !== manifest.tarEntries) {
          return { ok: false, reason: `the archive holds ${reader.stats.entries} entries, manifest says ${manifest.tarEntries}` };
        }
        for (const item of manifest.sqlite ?? []) {
          const file = embedded.get(item.rel);
          if (!fs.existsSync(file)) return { ok: false, reason: "an embedded database is missing" };
          const info = await inspectSqliteFile(file, { signal, timeoutMs });
          if (!info.integrityOk) {
            return { ok: false, reason: "an embedded database fails its integrity check", integrityOnly: item.integrityOk === false };
          }
          if (JSON.stringify(info.tables) !== JSON.stringify(item.tables)) return { ok: false, reason: "an embedded database's row counts differ" };
        }
      } finally {
        clearTimeout(deadline);
        killGroup(tar);
        await tarExit;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } else if (manifest.kind === "mac-sqlite") {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mac-check-"));
      fs.chmodSync(dir, 0o700);
      const tmp = path.join(dir, "check.db");
      try {
        await pipeline([...stages, fs.createWriteStream(tmp, { mode: 0o600 })], signal ? { signal } : {});
        await done;
        const info = await inspectSqliteFile(tmp, { signal });
        // Never ok for a database that fails integrity_check. When the
        // manifest already recorded that failure, the file is still the only
        // copy of a damaged database: `integrityOnly` tells the runner to keep
        // it but report the set as failed.
        if (!info.integrityOk) return { ok: false, reason: "sqlite integrity check failed", integrityOnly: manifest.integrityOk === false };
        if (JSON.stringify(info.tables) !== JSON.stringify(manifest.tables)) return { ok: false, reason: "sqlite row counts differ" };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } else if (manifest.kind === "mac-git") {
      const chunks = [];
      let total = 0;
      const collect = new Transform({
        transform(chunk, _encoding, callback) {
          total += chunk.length;
          if (total > GIT_DOC_CAP + 1024) callback(Object.assign(new Error("too large"), { code: "GIT_TOO_LARGE" }));
          else {
            chunks.push(chunk);
            callback();
          }
        },
      });
      await pipeline([...stages, collect], signal ? { signal } : {});
      await done;
      const doc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      for (const repo of doc.repos) {
        const bundles = [repo.bundleBase64, ...repo.worktrees.map((wt) => wt.detachedBundleBase64)].filter(Boolean);
        for (const b64 of bundles) {
          const listed = await runCapture(GIT, ["bundle", "list-heads", "-"], { input: Buffer.from(b64, "base64"), timeoutMs: 120_000 });
          if (listed.code !== 0 || !listed.stdout.length) return { ok: false, reason: "a git bundle could not be read" };
        }
      }
    } else {
      return { ok: false, reason: `unknown manifest kind ${manifest.kind}` };
    }
  } catch (error) {
    kill();
    await done.catch(() => {});
    return { ok: false, reason: error.code === "DECRYPT_FAILED" ? "could not decrypt" : `check failed (${error.code ?? error.name})` };
  }

  const digest = hash.digest("hex");
  if (digest !== manifest.plaintextSha256 || bytes !== manifest.plaintextBytes) return { ok: false, reason: "plaintext hash differs from the manifest" };
  if (manifest.kind === "mac-tar" && (manifest.torn ?? []).length) return { ok: false, reason: "a file was torn during the read" };
  return { ok: true, manifest };
}

/** True when this set (or partition) has changed since its last written snapshot. */
export function shouldWrite(state, set, partition, fingerprint) {
  const key = partition ? `${set.name}.m${partition}` : set.name;
  const prior = state?.sets?.[key];
  return !prior || prior.fingerprint !== fingerprint;
}

