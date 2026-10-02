/**
 * Walk one Mac backup set: which files it would capture, which it holds back
 * and why, and a fingerprint that changes only when the set's files change.
 *
 * Nothing here prints anything. Callers decide what may be shown: counts for
 * work sets, paths only for personal sets and only on request (plan D4).
 *
 * The walker never follows a symlink and never descends into a symlinked
 * folder (it records the link itself). Sockets, FIFOs and devices are
 * skipped. A folder that times out or deadlocks on read (EDEADLK/ETIMEDOUT,
 * a cloud placeholder nothing on this Mac can open) is counted as a
 * placeholder, not as unreadable data; anything else that cannot be read is
 * reported as unreadable, which fails the set.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------- secrets

// Plan D9. Names are matched against the file's own name; folders against any
// path segment (or, for multi-segment entries, a HOME-relative prefix).
const SECRET_NAME_PATTERNS = [
  /^\.env(\..*)?$/,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /^id_/,
  /^token$/,
  /token.*\.json$/i,
  /^auth\.json$/,
  /^oauth_creds\.json$/,
  /^credentials/i,
  /secret/i,
  /^push-keys\.json$/,
  /^notify\.json$/,
  /\.runtime\.env$/,
  /^deployment-secrets\.json$/,
  /^database-connection\.json$/,
  /^vercel-env-payload\.json$/,
  /^initial-setup-codes\.csv$/,
  /^config\.json\.bak-/,
  /^link-qr\.png$/,
  /^\.netrc$/,
  /^\.npmrc$/,
];
const SECRET_FOLDER_SEGMENTS = new Set([".ssh", ".plaud", ".supabase", ".mcp-auth", ".image-studio"]);
const SECRET_FOLDER_PREFIXES = [".local/share/signal-cli", ".claude/local-recovery"];

export function isSecretName(name) {
  if (/^\.env\..*\.example$|^\.env\.example$|\.example$/.test(name)) return false;
  return SECRET_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

export function isSecretFolder(rel) {
  const parts = rel.split("/");
  if (parts.some((part) => SECRET_FOLDER_SEGMENTS.has(part))) return true;
  return SECRET_FOLDER_PREFIXES.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`));
}

// Built from pieces so this file never contains a string a scanner would read
// as a real key.
const KEY_SHAPES = [
  new RegExp(["-----BEGIN ", "[A-Z ]*", "PRIVATE KEY-----"].join("")),
  new RegExp(["sk", "-ant-", "[A-Za-z0-9_-]{20,}"].join("")),
  new RegExp(["AK", "IA", "[0-9A-Z]{16}"].join("")),
  new RegExp(["gh", "p_", "[A-Za-z0-9]{30,}"].join("")),
  new RegExp(["github", "_pat_", "[A-Za-z0-9_]{20,}"].join("")),
  new RegExp(["xox", "[abposr]-", "[A-Za-z0-9-]{10,}"].join("")),
  new RegExp(["AI", "za", "[0-9A-Za-z_-]{35}"].join("")),
];

export function hasSecretContent(buffer) {
  const text = buffer.toString("utf8");
  return KEY_SHAPES.some((pattern) => pattern.test(text));
}

// ------------------------------------------------------------ work markers

// Lane 0 finding 20: counts-only probe for OptimuMedicine material in a
// personal set. Deliberately specific: the bare words "claim" and "EOB" hit
// hundreds of unrelated church and documentation files (measured 2026-10-02).
const WORK_MARKER = /optimumedicine|revenue cycle|\bhmsa\b|mp cloud|\bom-rcm\b|\bclaim (?:id|number|status)\b|\bremittance advice\b/i;

export function hasWorkMarker(text) {
  return WORK_MARKER.test(text);
}

// --------------------------------------------------------------- excludes

export const DEFAULT_REGENERABLE = [
  "node_modules", ".venv", "__pycache__", ".pytest_cache", ".next", ".build", "dist", ".worktrees", "test-results", ".DS_Store",
];

// Never walked by any set: this job's own output, the church job's output,
// and (except for om-history) the old OptimuMedicine project, which Anthony
// asked agents not to view (Lane 0 finding 22).
const GLOBAL_EXCLUDES = ["Backups/mac-data", "Backups/church-data"];
const OLD_PROJECT = "Projects/OptimuMedicine";

function globToRegex(pattern) {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${escaped}$`);
}

/** HOME-relative exclude: exact path or anything under it; `*` within one segment. */
function makeExcluder(patterns) {
  const regexes = patterns.map((pattern) => globToRegex(pattern));
  return (rel) => regexes.some((regex) => {
    if (regex.test(rel)) return true;
    const parts = rel.split("/");
    for (let i = parts.length - 1; i > 0; i -= 1) {
      if (regex.test(parts.slice(0, i).join("/"))) return true;
    }
    return false;
  });
}

// ---------------------------------------------------------------- sources

/** Expand a HOME-relative source with one-segment `*` globs into rel paths. */
export function expandSource(home, source) {
  const parts = source.split("/");
  let matches = [""];
  for (const part of parts) {
    const next = [];
    for (const base of matches) {
      if (part.includes("*")) {
        let names = [];
        try {
          names = fs.readdirSync(path.join(home, base));
        } catch {
          names = [];
        }
        const regex = globToRegex(part);
        for (const name of names.sort()) if (regex.test(name)) next.push(base ? `${base}/${name}` : name);
      } else {
        const rel = base ? `${base}/${part}` : part;
        let exists = false;
        try {
          fs.lstatSync(path.join(home, rel));
          exists = true;
        } catch (error) {
          // ENOTDIR: a glob segment matched a file (e.g. .DS_Store) where a folder was expected.
          exists = error.code !== "ENOENT" && error.code !== "ENOTDIR";
        }
        if (exists) next.push(rel);
      }
    }
    matches = next;
  }
  return matches;
}

/**
 * Modified and untracked files of a repository, HOME-relative, read with
 * `git --no-optional-locks status` so nothing is written into the repo.
 * Deleted paths are skipped (there is nothing to copy).
 */
export function gitDirtyFiles(home, repoRel, { exec = execFileSync } = {}) {
  const repo = path.join(home, repoRel);
  const out = exec("git", ["--no-optional-locks", "-C", repo, "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  const fields = out.split("\0");
  const files = [];
  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    if (status[0] === "R" || status[0] === "C") i += 1; // the next field is the old name
    if (status.includes("D")) continue;
    files.push(repoRel ? `${repoRel}/${file}` : file);
  }
  return files;
}

// ---------------------------------------------------------------- walking

const HEADER_BYTES = 16;
const TEXT_SCAN_LIMIT = 1024 * 1024;
const PLACEHOLDER_CODES = new Set(["EDEADLK", "ETIMEDOUT"]);
const GIT_DIRTY_FILE_CAP = 50 * 1024 * 1024;

function readSmall(abs, size) {
  const fd = fs.openSync(abs, "r");
  try {
    const length = Math.min(size, TEXT_SCAN_LIMIT);
    const buffer = Buffer.alloc(Math.max(length, 0));
    let offset = 0;
    while (offset < length) {
      const read = fs.readSync(fd, buffer, offset, length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

function setConfigDigest(set) {
  const { name, kind, compress, sources, exclude, partitionBy, rawSqlite, keepRegenerable, allowSecrets } = set;
  return JSON.stringify({ name, kind, compress, sources, exclude, partitionBy, rawSqlite, keepRegenerable, allowSecrets });
}

function fingerprintOf(set, files) {
  const hash = createHash("sha256").update(setConfigDigest(set)).update("\0");
  for (const file of files) {
    hash.update(`${file.rel}\0${file.type}\0${file.size}\0${file.mtimeMs}\0${file.ctimeMs}\0${file.ino}\0${file.mode}\n`);
  }
  return hash.digest("hex");
}

function partitionKey(file) {
  return new Date(file.mtimeMs).toISOString().slice(0, 7);
}

/**
 * Walk a tar or mirror set (an sqlite set walks just its database file; git
 * sets are fingerprinted by scripts/mac-snapshot.mjs from refs and status).
 */
export function walkSet(set, { home, gitExec = execFileSync } = {}) {
  const result = {
    files: [],
    heldBack: [],
    excludedRegenerable: 0,
    unreadable: [],
    placeholders: 0,
    missing: [],
    sqliteDbs: [],
    skippedLarge: [],
    partitions: null,
    fingerprint: "",
    bytes: 0,
  };
  const seen = new Set();
  const isExcluded = makeExcluder([...GLOBAL_EXCLUDES, ...(set.exclude ?? [])]);
  const regenerable = new Set(DEFAULT_REGENERABLE.filter((name) => !(set.keepRegenerable ?? []).includes(name)));
  const keepLogs = (set.keepRegenerable ?? []).includes("*.log");
  const allowSecrets = new Set(set.allowSecrets ?? []);
  const touchesOldProject = (rel) => rel === OLD_PROJECT || rel.startsWith(`${OLD_PROJECT}/`);
  const allowOldProject = set.name === "om-history";
  const scanContent = !set.opaque;

  const visitFile = (rel, stat, { capBytes } = {}) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    if (!allowSecrets.has(rel) && isSecretName(path.basename(rel))) {
      result.heldBack.push(rel);
      return;
    }
    if (capBytes && stat.size > capBytes) {
      result.skippedLarge.push(rel);
      return;
    }
    const entry = {
      rel,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      mode: stat.mode,
      type: "file",
    };
    if (scanContent) {
      let head;
      try {
        head = readSmall(path.join(home, rel), stat.size);
      } catch (error) {
        if (PLACEHOLDER_CODES.has(error.code)) result.placeholders += 1;
        else result.unreadable.push({ rel, code: error.code ?? "EREAD" });
        return;
      }
      if (head.subarray(0, HEADER_BYTES).toString("latin1").startsWith("SQLite format 3") && !set.rawSqlite && set.kind === "tar") {
        // Lane 0 finding 14: a live database inside a tar set is snapshotted
        // through sqlite .backup, never archived raw. Its -wal/-shm siblings
        // are left out of the tar for the same reason.
        result.sqliteDbs.push(rel);
        return;
      }
      if (!allowSecrets.has(rel) && head.length > 0 && !head.subarray(0, 8192).includes(0) && hasSecretContent(head)) {
        result.heldBack.push(rel);
        return;
      }
    }
    result.files.push(entry);
  };

  const visit = (rel, { capBytes } = {}) => {
    if (seen.has(rel)) return;
    if (isExcluded(rel)) return;
    if (touchesOldProject(rel) && !allowOldProject) return;
    if (isSecretFolder(rel) && !allowSecrets.has(rel)) {
      result.heldBack.push(rel);
      return;
    }
    const base = path.basename(rel);
    if (regenerable.has(base) || (base.endsWith(".log") && !keepLogs)) {
      result.excludedRegenerable += 1;
      return;
    }
    let stat;
    try {
      stat = fs.lstatSync(path.join(home, rel));
    } catch (error) {
      if (PLACEHOLDER_CODES.has(error.code)) result.placeholders += 1;
      else if (error.code !== "ENOENT") result.unreadable.push({ rel, code: error.code ?? "ESTAT" });
      return;
    }
    if (stat.isSymbolicLink()) {
      seen.add(rel);
      result.files.push({ rel, size: 0, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, mode: stat.mode, type: "symlink" });
      return;
    }
    if (stat.isDirectory()) {
      seen.add(rel);
      let names;
      try {
        names = fs.readdirSync(path.join(home, rel));
      } catch (error) {
        if (PLACEHOLDER_CODES.has(error.code)) result.placeholders += 1;
        else result.unreadable.push({ rel, code: error.code ?? "EREADDIR" });
        return;
      }
      if (names.length === 0) {
        result.files.push({ rel, size: 0, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, mode: stat.mode, type: "dir" });
      }
      for (const name of names.sort()) visit(`${rel}/${name}`, { capBytes });
      return;
    }
    if (!stat.isFile()) return; // sockets, FIFOs, devices
    visitFile(rel, stat, { capBytes });
  };

  if (set.kind === "sqlite") {
    const rel = set.sqlite.db;
    try {
      const stat = fs.statSync(path.join(home, rel));
      result.files.push({ rel, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, mode: stat.mode, type: "file" });
      for (const suffix of ["-wal"]) {
        try {
          const side = fs.statSync(path.join(home, `${rel}${suffix}`));
          result.files.push({ rel: `${rel}${suffix}`, size: side.size, mtimeMs: side.mtimeMs, ctimeMs: side.ctimeMs, ino: side.ino, mode: side.mode, type: "file" });
        } catch {
          // no WAL file
        }
      }
    } catch (error) {
      if (error.code === "ENOENT") result.missing.push(rel);
      else result.unreadable.push({ rel, code: error.code ?? "ESTAT" });
    }
  } else {
    for (const source of set.sources ?? []) {
      if (source && typeof source === "object" && source.gitDirty !== undefined) {
        let dirty = [];
        try {
          dirty = gitDirtyFiles(home, source.gitDirty, { exec: gitExec });
        } catch (error) {
          result.unreadable.push({ rel: source.gitDirty || ".", code: error.code ?? "EGIT" });
          continue;
        }
        for (const rel of dirty) visit(rel, { capBytes: GIT_DIRTY_FILE_CAP });
        continue;
      }
      const matches = expandSource(home, source);
      if (matches.length === 0) {
        result.missing.push(source);
        continue;
      }
      for (const rel of matches) visit(rel);
    }
  }

  // -wal and -shm files of a database that is snapshotted are never archived raw.
  if (result.sqliteDbs.length) {
    const dbs = new Set(result.sqliteDbs);
    result.files = result.files.filter((file) => !dbs.has(file.rel.replace(/-(wal|shm|journal)$/, "")));
  }

  result.files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  result.bytes = result.files.reduce((sum, file) => sum + file.size, 0);
  const sqliteStats = result.sqliteDbs.map((rel) => {
    const stat = fs.statSync(path.join(home, rel));
    return { rel, type: "sqlite", size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, mode: stat.mode };
  });
  result.fingerprint = fingerprintOf(set, [...result.files, ...sqliteStats]);

  if (set.partitionBy === "mtime-month") {
    const partitions = {};
    for (const file of result.files) {
      const key = partitionKey(file);
      partitions[key] ??= { files: [], bytes: 0, fingerprint: "" };
      partitions[key].files.push(file);
      partitions[key].bytes += file.size;
    }
    for (const value of Object.values(partitions)) value.fingerprint = fingerprintOf(set, value.files);
    result.partitions = partitions;
  }
  return result;
}

/**
 * Counts-only scan of a walk for OptimuMedicine markers: file names, text
 * files under 1 MiB, and every text column of the SQLite databases it found.
 * Returns numbers only, never which file matched.
 */
export function probeWorkMarkers(set, walk, { home, sqliteExec = execFileSync } = {}) {
  const counts = { nameHits: 0, textHits: 0, sqliteHits: 0 };
  const allow = new Set(set.markerAllowlist ?? []);
  for (const file of walk.files) {
    if (allow.has(file.rel) || file.type !== "file") continue;
    if (hasWorkMarker(file.rel)) counts.nameHits += 1;
    if (file.size > TEXT_SCAN_LIMIT) continue;
    let buffer;
    try {
      buffer = readSmall(path.join(home, file.rel), file.size);
    } catch {
      continue;
    }
    if (buffer.subarray(0, 8192).includes(0)) continue;
    if (hasWorkMarker(buffer.toString("utf8"))) counts.textHits += 1;
  }
  const dbs = set.kind === "sqlite" ? walk.files.filter((file) => file.rel === set.sqlite.db).map((file) => file.rel) : walk.sqliteDbs;
  counts.probeErrors = 0;
  for (const rel of dbs) {
    if (allow.has(rel)) continue;
    try {
      if (sqliteHasWorkMarker(path.join(home, rel), sqliteExec)) counts.sqliteHits += 1;
    } catch {
      // A database that cannot be probed is not assumed clean.
      counts.probeErrors += 1;
    }
  }
  counts.total = counts.nameHits + counts.textHits + counts.sqliteHits + counts.probeErrors;
  return counts;
}

function sqliteHasWorkMarker(dbPath, exec) {
  // immutable=1 opens without taking locks or creating -shm files, so the
  // probe works on a database whose folder this job may not write to. It may
  // read a slightly stale page set, which is fine for a yes/no count.
  const uri = `file:${encodeURI(dbPath).replace(/\?/g, "%3F").replace(/#/g, "%23")}?immutable=1`;
  const run = (sql) => exec("/usr/bin/sqlite3", ["-readonly", uri, sql], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const quoteId = (name) => `"${name.replace(/"/g, '""')}"`;
  const tables = run("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';").split("\n").filter(Boolean);
  const terms = ["%optimumedicine%", "%revenue cycle%", "%hmsa%", "%mp cloud%"];
  for (const table of tables) {
    const columns = run(`SELECT name FROM pragma_table_info('${table.replace(/'/g, "''")}');`).split("\n").filter(Boolean);
    if (!columns.length) continue;
    const where = columns
      .flatMap((column) => terms.map((term) => `lower(CAST(${quoteId(column)} AS TEXT)) LIKE '${term}'`))
      .join(" OR ");
    const found = run(`SELECT EXISTS(SELECT 1 FROM ${quoteId(table)} WHERE ${where});`).trim();
    if (found === "1") return true;
  }
  return false;
}
