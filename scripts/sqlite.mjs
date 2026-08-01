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
import { execFileSync } from "node:child_process";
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
