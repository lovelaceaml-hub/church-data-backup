/**
 * SQLite database backups (Personal Plaud, and any future SQLite-backed app).
 *
 * Unlike Firestore/Postgres, a SQLite database is not dumped as JSON rows —
 * the file itself IS the backup, byte-identical, so a restore is "put the
 * file back" rather than "replay every insert". Two things make that safe:
 *
 *   - `.backup` (not `cp`) takes a CONSISTENT snapshot even while the app is
 *     writing to the live file under WAL. A plain file copy of a WAL-mode
 *     database can capture a torn, uncheckpointed state.
 *   - Every dump is integrity-checked before it is trusted enough to encrypt
 *     and ship offsite. A backup of a corrupt database is still saved (it
 *     may be partially recoverable and it is the only copy), but is marked
 *     as a real failure rather than a quiet success.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SQLITE = "/usr/bin/sqlite3";

/**
 * Run one or more dot-commands/SQL statements against a database file and
 * return stdout. Kept to a single helper so every call site handles the
 * same error shape.
 */
function run(dbPath, sql) {
  return execFileSync(SQLITE, [dbPath, sql], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Table names, excluding SQLite's own bookkeeping tables. */
function tableNames(dbPath) {
  return run(dbPath, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Row count per table. One query per table — a handful of tables, so this is fast. */
function rowCounts(dbPath) {
  const counts = {};
  for (const name of tableNames(dbPath)) {
    counts[name] = parseInt(run(dbPath, `SELECT COUNT(*) FROM "${name.replace(/"/g, '""')}";`).trim(), 10) || 0;
  }
  return counts;
}

/** `true` only when SQLite itself reports the database is intact. */
function integrityOk(dbPath) {
  return run(dbPath, "PRAGMA integrity_check;").trim() === "ok";
}

/**
 * Take a consistent snapshot of a live SQLite database and return it as a
 * Buffer, plus the counts and integrity result measured from that SAME
 * snapshot (not the live file, which could keep changing underneath us).
 */
export function dumpSqlite(dbPath) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`no such file: ${dbPath}`);
  }
  const tmp = path.join(os.tmpdir(), `sqlite-backup-${process.pid}-${Date.now()}.db`);
  try {
    // `.backup` is a dot-command, so it must travel as ONE argv element.
    run(dbPath, `.backup '${tmp}'`);
    const ok = integrityOk(tmp);
    const tables = rowCounts(tmp);
    const buffer = fs.readFileSync(tmp);
    return { buffer, integrityOk: ok, tables, rows: Object.values(tables).reduce((a, b) => a + b, 0) };
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(`${tmp}-wal`, { force: true });
    fs.rmSync(`${tmp}-shm`, { force: true });
  }
}

/**
 * Run sqlite3 (optionally under `lockf`) as a killable child process, so a
 * caller's deadline or abort really stops it. Lane 0 finding 8: the old
 * execFileSync path had no timeout, so a stuck snapshot could hold the shared
 * backup lock forever.
 */
function runTool(tool, toolArgs, { timeoutMs = 10 * 60 * 1000, signal, lock, label } = {}) {
  return new Promise((resolve, reject) => {
    const command = lock ? "/usr/bin/lockf" : tool;
    const argv = lock ? ["-k", "-t", String(lock.waitSeconds ?? 600), lock.file, tool, ...toolArgs] : toolArgs;
    // Its own process group: a deadline kills lockf AND the command it
    // started, and the promise settles only once they have exited, so nothing
    // keeps working after the caller has cleaned up its temp folder.
    const child = spawn(command, argv, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let killedWith = null;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk.slice(0, 2000); });
    const kill = (code, message) => {
      if (killedWith) return;
      killedWith = Object.assign(new Error(message), { code });
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => kill("SQLITE_TIMEOUT", `${label} timed out`), timeoutMs);
    const onAbort = () => kill("ABORT_ERR", `${label} aborted`);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (killedWith) reject(killedWith);
      else if (code === 0) resolve(stdout);
      else if (lock && code === 75) reject(Object.assign(new Error("database lock busy"), { code: "SQLITE_LOCK_BUSY" }));
      else reject(Object.assign(new Error(`${label} exited ${code}: ${stderr.trim().slice(0, 200)}`), { code: "SQLITE_FAILED" }));
    });
  });
}

function runAsync(args, options = {}) {
  return runTool(SQLITE, args, { ...options, label: "sqlite3" });
}

/** Copy one file with /bin/cp (under the app's lock when given), killable like runAsync. */
async function runCopy(from, to, options = {}) {
  await runTool("/bin/cp", [from, to], { ...options, label: "database copy" });
  fs.chmodSync(to, 0o600);
}

/**
 * True for a database in WAL mode that no process has open right now (no
 * -shm file). Opening such a file, even with -readonly, may create a -shm
 * beside it, so it is snapshotted from a private copy instead.
 */
function idleWal(dbPath) {
  if (fs.existsSync(`${dbPath}-shm`)) return false;
  try {
    const fd = fs.openSync(dbPath, "r");
    try {
      const header = Buffer.alloc(20);
      fs.readSync(fd, header, 0, 20, 0);
      return header.subarray(0, 15).toString("latin1") === "SQLite format 3" && header[18] === 2 && header[19] === 2;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * A consistent snapshot of a live database in a private temp folder, for the
 * Mac data job. `VACUUM INTO` copies the database inside ONE read
 * transaction, so a busy writer cannot make it restart page by page the way
 * `.backup` does (Lane 0 finding 8), and the copy is a plain, compact file
 * with no WAL. `lock` holds an app's own lock file while copying (Browser
 * Shield). The temp copy is the one documented plaintext exception: it lives
 * a few seconds in the per-user TMPDIR (0700 folder) and `cleanup()` removes
 * it; callers call cleanup in `finally`.
 */
export async function snapshotSqliteFile(dbPath, { lock, timeoutMs, signal } = {}) {
  if (!fs.existsSync(dbPath)) throw Object.assign(new Error("database file not found"), { code: "ENOENT" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mac-sqlite-"));
  fs.chmodSync(dir, 0o700);
  const tmpPath = path.join(dir, "snapshot.db");
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const quoted = tmpPath.replace(/'/g, "''");
    try {
      if (idleWal(dbPath)) throw Object.assign(new Error("unable to open database file (idle WAL)"), { code: "SQLITE_FAILED" });
      await runAsync(["-readonly", dbPath, `VACUUM INTO '${quoted}'`], { timeoutMs, signal, lock });
    } catch (error) {
      // A WAL database whose -shm does not exist (an idle app, an archived
      // copy) is never opened in place: -readonly may fail, or may create a
      // -shm beside it (Section 3 review).
      // A normal open of the live file could run recovery or checkpoint it on
      // close, which writes to the source. Instead the database and its WAL
      // are copied into this private temp folder (under the app's lock when
      // it has one) and the snapshot is taken from that copy. The source is
      // re-checked afterwards; if it changed during the copy, the snapshot is
      // refused rather than trusted.
      if (error.code !== "SQLITE_FAILED" || !/unable to open database file/.test(error.message)) throw error;
      fs.rmSync(tmpPath, { force: true });
      const stamp = (file) => {
        try {
          const stat = fs.statSync(file);
          return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        } catch {
          return "absent";
        }
      };
      const before = [stamp(dbPath), stamp(`${dbPath}-wal`)].join("|");
      const copy = path.join(dir, "source.db");
      await runCopy(dbPath, copy, { lock, timeoutMs, signal });
      if (fs.existsSync(`${dbPath}-wal`)) await runCopy(`${dbPath}-wal`, `${copy}-wal`, { lock, timeoutMs, signal });
      if ([stamp(dbPath), stamp(`${dbPath}-wal`)].join("|") !== before) {
        throw Object.assign(new Error("database changed while it was being copied"), { code: "SQLITE_CHANGED" });
      }
      await runAsync([copy, `VACUUM INTO '${quoted}'`], { timeoutMs, signal });
      fs.rmSync(copy, { force: true });
      fs.rmSync(`${copy}-wal`, { force: true });
      fs.rmSync(`${copy}-shm`, { force: true });
    }
    fs.chmodSync(tmpPath, 0o600);
    const integrity = (await runAsync([tmpPath, "PRAGMA integrity_check;"], { timeoutMs, signal })).trim() === "ok";
    const names = (await runAsync([tmpPath, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;"], { timeoutMs, signal }))
      .split("\n").map((name) => name.trim()).filter(Boolean);
    const tables = {};
    for (const name of names) {
      const count = await runAsync([tmpPath, `SELECT COUNT(*) FROM "${name.replace(/"/g, '""')}";`], { timeoutMs, signal });
      tables[name] = parseInt(count.trim(), 10) || 0;
    }
    return { tmpPath, integrityOk: integrity, tables, rows: Object.values(tables).reduce((a, b) => a + b, 0), cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * Integrity and row counts of a database file that is already a private temp
 * copy (Mac verify and restore rehearsals), with the same deadline handling.
 */
export async function inspectSqliteFile(dbPath, { timeoutMs, signal } = {}) {
  const integrity = (await runAsync([dbPath, "PRAGMA integrity_check;"], { timeoutMs, signal })).trim() === "ok";
  const names = (await runAsync([dbPath, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;"], { timeoutMs, signal }))
    .split("\n").map((name) => name.trim()).filter(Boolean);
  const tables = {};
  for (const name of names) {
    tables[name] = parseInt((await runAsync([dbPath, `SELECT COUNT(*) FROM "${name.replace(/"/g, '""')}";`], { timeoutMs, signal })).trim(), 10) || 0;
  }
  return { integrityOk: integrity, tables, rows: Object.values(tables).reduce((a, b) => a + b, 0) };
}

/**
 * Inspect an already-decrypted SQLite file (verify/restore use this on the
 * output of decryptFrom, so this never touches the live database).
 */
export function inspectSqliteBuffer(buffer) {
  const tmp = path.join(os.tmpdir(), `sqlite-inspect-${process.pid}-${Date.now()}.db`);
  fs.writeFileSync(tmp, buffer);
  try {
    return { integrityOk: integrityOk(tmp), tables: rowCounts(tmp) };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
