import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

// Must come before any scripts/ import; see test/_isolate.mjs for why.
import { TEST_ROOT } from "./_isolate.mjs";

process.env.TMPDIR = fs.mkdtempSync(path.join(TEST_ROOT, "tmpdir-"));

import { decryptFrom } from "../scripts/lib.mjs";
import { snapshotSqliteFile } from "../scripts/sqlite.mjs";
import { checkSnapshot, snapshotStamp, writeSqliteSnapshot } from "../scripts/mac-snapshot.mjs";

const PASS = "test-passphrase-not-a-secret";
const sql = (db, statement) => execFileSync("/usr/bin/sqlite3", [db, statement], { encoding: "utf8" }).trim();

function scratch(label) {
  return fs.mkdtempSync(path.join(TEST_ROOT, `${label}-`));
}

function macSqliteTemps() {
  return fs.readdirSync(process.env.TMPDIR).filter((name) => name.startsWith("mac-sqlite-") || name.startsWith("mac-check-"));
}

test("a WAL database with uncheckpointed rows is captured whole and passes its integrity check", async () => {
  const home = scratch("wal");
  const db = path.join(home, "app.db");
  sql(db, "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(a);");
  // Hold a connection open while writing so the rows stay in the WAL.
  const writer = spawn("/usr/bin/sqlite3", [db], { stdio: ["pipe", "ignore", "ignore"] });
  writer.stdin.write("PRAGMA wal_autocheckpoint=0; BEGIN; INSERT INTO t VALUES (1),(2),(3),(4),(5); COMMIT;\n");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(fs.statSync(`${db}-wal`).size > 0, "rows sit in the WAL");

  const before = macSqliteTemps().length;
  const set = { name: "demo-db", kind: "sqlite", sqlite: { db: "app.db" } };
  const outDir = scratch("wal-out");
  const result = await writeSqliteSnapshot(set, { home, outDir, stamp: snapshotStamp(), pass: PASS });
  writer.stdin.end(".quit\n");
  assert.equal(result.ok, true);
  assert.equal(result.manifest.rows, 5);
  assert.equal(result.manifest.integrityOk, true);
  assert.equal(macSqliteTemps().length, before, "the temp copy is removed");

  const restored = path.join(scratch("wal-restored"), "restored.db");
  fs.writeFileSync(restored, zlib.gunzipSync(decryptFrom(result.file, PASS)));
  assert.equal(sql(restored, "SELECT count(*) FROM t;"), "5");
  assert.equal((await checkSnapshot(result.file, result.manifestFile, PASS)).ok, true);
});

test("a snapshot finishes while another process commits every 100 ms", async () => {
  const home = scratch("busy");
  const db = path.join(home, "busy.db");
  sql(db, "PRAGMA journal_mode=WAL; CREATE TABLE t(a, b);");
  sql(db, `INSERT INTO t SELECT value, randomblob(2000) FROM generate_series(1, 20000);`);
  let stop = false;
  let commits = 0;
  const writer = (async () => {
    while (!stop) {
      execFileSync("/usr/bin/sqlite3", [db, "INSERT INTO t VALUES (random(), randomblob(500));"]);
      commits += 1;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
  try {
    const started = Date.now();
    const snap = await snapshotSqliteFile(db, { timeoutMs: 60_000 });
    try {
      assert.equal(snap.integrityOk, true);
      assert.ok(snap.rows >= 20000);
    } finally {
      snap.cleanup();
    }
    assert.ok(Date.now() - started < 30_000);
  } finally {
    stop = true;
    await writer;
  }
  assert.ok(commits > 0, "the writer really committed during the run");
});

test("a snapshot that outlives its deadline is killed and leaves no temp copy", async () => {
  const home = scratch("deadline");
  const db = path.join(home, "big.db");
  sql(db, "CREATE TABLE t(a, b); INSERT INTO t SELECT value, randomblob(4000) FROM generate_series(1, 30000);");
  const before = macSqliteTemps().length;
  await assert.rejects(snapshotSqliteFile(db, { timeoutMs: 1 }), (error) => error.code === "SQLITE_TIMEOUT");
  assert.equal(macSqliteTemps().length, before);
});

test("a database guarded by its app's lock file is copied while holding that lock", async () => {
  const home = scratch("locked");
  const db = path.join(home, "archive.sqlite3");
  sql(db, "CREATE TABLE t(a); INSERT INTO t VALUES (1);");
  const lockFile = `${db}.lock`;
  fs.writeFileSync(lockFile, "");
  const set = { name: "shield", kind: "sqlite", sqlite: { db: "archive.sqlite3", lock: "archive.sqlite3.lock" } };
  const result = await writeSqliteSnapshot(set, { home, outDir: scratch("locked-out"), stamp: snapshotStamp(), pass: PASS });
  assert.equal(result.manifest.rows, 1);

  const holder = spawn("/usr/bin/lockf", ["-k", lockFile, "/bin/sleep", "20"], { stdio: "ignore" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  try {
    await assert.rejects(
      snapshotSqliteFile(db, { lock: { file: lockFile, waitSeconds: 0 } }),
      (error) => error.code === "SQLITE_LOCK_BUSY"
    );
  } finally {
    holder.kill("SIGKILL");
  }
});

test("a corrupt database is still saved but the set is reported failed", async () => {
  const home = scratch("corrupt");
  const db = path.join(home, "bad.db");
  sql(db, "CREATE TABLE t(a); INSERT INTO t SELECT value FROM generate_series(1, 5000); CREATE INDEX i ON t(a);");
  // Damage an index page (not the header) so the file opens but fails integrity_check.
  const bytes = fs.readFileSync(db);
  const page = 4096;
  for (let i = bytes.length - page + 100; i < bytes.length - page + 400; i += 1) bytes[i] = 0x55;
  fs.writeFileSync(db, bytes);
  const set = { name: "bad-db", kind: "sqlite", sqlite: { db: "bad.db" } };
  try {
    const result = await writeSqliteSnapshot(set, { home, outDir: scratch("corrupt-out"), stamp: snapshotStamp(), pass: PASS });
    assert.ok(fs.existsSync(result.file), "the only copy is still saved");
    assert.equal(result.ok, false);
  } catch (error) {
    // Some damage makes VACUUM INTO refuse outright; that is a failed set too.
    assert.match(error.code, /SQLITE_FAILED/);
  }
});

test("an idle WAL database that -readonly cannot open is snapshotted from a private copy, leaving its folder untouched", async () => {
  const home = scratch("idle-wal");
  const db = path.join(home, "idle.db");
  // Leave a WAL file behind with no -shm, as a crashed or archived app would.
  const writer = spawn("/usr/bin/sqlite3", [db], { stdio: ["pipe", "ignore", "ignore"] });
  writer.stdin.write("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(a); INSERT INTO t VALUES (1),(2);\n");
  await new Promise((resolve) => setTimeout(resolve, 300));
  const wal = fs.readFileSync(`${db}-wal`);
  const main = fs.readFileSync(db);
  writer.kill("SIGKILL");
  fs.rmSync(`${db}-shm`, { force: true });
  fs.writeFileSync(`${db}-wal`, wal);
  fs.writeFileSync(db, main);
  const listing = () => fs.readdirSync(home).sort().map((name) => `${name}:${fs.statSync(path.join(home, name)).size}`).join(",");
  const before = listing();
  fs.chmodSync(home, 0o555); // nothing may be created beside the database
  try {
    const snap = await snapshotSqliteFile(db, { timeoutMs: 60_000 });
    try {
      assert.equal(snap.integrityOk, true);
      assert.equal(snap.rows, 2, "rows that were only in the WAL are captured");
    } finally {
      snap.cleanup();
    }
  } finally {
    fs.chmodSync(home, 0o755);
  }
  assert.equal(listing(), before, "no -shm, no checkpoint, nothing changed in the source folder");
});

test("a deadline while waiting on an app's lock kills lockf and its command, and settles promptly", async () => {
  const home = scratch("lock-deadline");
  const db = path.join(home, "archive.sqlite3");
  sql(db, "CREATE TABLE t(a);");
  const lockFile = `${db}.lock`;
  fs.writeFileSync(lockFile, "");
  const holder = spawn("/usr/bin/lockf", ["-k", lockFile, "/bin/sleep", "30"], { stdio: "ignore" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const before = macSqliteTemps().length;
  const started = Date.now();
  try {
    await assert.rejects(
      snapshotSqliteFile(db, { lock: { file: lockFile, waitSeconds: 30 }, timeoutMs: 500 }),
      (error) => error.code === "SQLITE_TIMEOUT"
    );
  } finally {
    holder.kill("SIGKILL");
  }
  assert.ok(Date.now() - started < 5000);
  assert.equal(macSqliteTemps().length, before, "the temp folder is gone");
});

test("aborting a snapshot while sqlite3 is working kills it and settles promptly", async () => {
  const home = scratch("abort-running");
  const db = path.join(home, "big.db");
  sql(db, "CREATE TABLE t(a, b); INSERT INTO t SELECT value, randomblob(4000) FROM generate_series(1, 60000);");
  const before = macSqliteTemps().length;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  const started = Date.now();
  await assert.rejects(snapshotSqliteFile(db, { signal: controller.signal, timeoutMs: 60_000 }), (error) => error.code === "ABORT_ERR");
  assert.ok(Date.now() - started < 5000);
  assert.equal(macSqliteTemps().length, before);
});
